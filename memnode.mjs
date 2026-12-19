// memnode.mjs — one identity run from an in-memory peer.save, for the session
// API (sessions.mjs): a client that cannot run its own node (a Gemini sandbox:
// plain HTTPS only) hands its peer.save over TLS when it opens a session, the
// identity runs here while the session lives, and the updated file goes back to
// the client when it ends. Weili 2026-12-18: "in memory with long-poll session
// is good enough for this gemini case".
//
// Nothing of the identity goes to disk:
//   - The secret key stays in this process. The Peer gets it as `keyPair`, so
//     the SDK never reads or writes a peer.save.
//   - The SDK keeps its state (friend store, delivered ids, mailbox permits,
//     announce data key) in files beside `keyFile`; @decentnetwork/peer has no
//     in-memory store for them yet. Those files go into a per-session folder on
//     a RAM filesystem (sessions.mjs refuses one that is not tmpfs/ramfs unless
//     told otherwise for tests). At the end they are read back into the blob,
//     overwritten and removed. Crashed sessions' folders are wiped at startup.
//   - No inbox, outbox or friends file: events are held in memory until the
//     client polls them; actions are calls.
//   - Logs carry the userid only, never a key.
//
// The blob is the client's peer.save (decent-peer-tox-keypair-v1), optionally
// with a "meshState" field (that SDK state and the profile) from an earlier
// session. At the end only the new meshState goes back: never the secret key;
// the client merges it into its own peer.save. The SDK reads only
// format/publicKey/secretKey from a peer.save, so the merged file still works as
// an ordinary peer.save anywhere.
//
// The public key is derived from the secret key and must match: otherwise anyone
// could open a session with someone else's public key and a random secret key,
// hold that identity's slot and lock its owner out.
//
// No packet, friend rule or wire change: a Peer with the same options node.mjs uses.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSdk } from "./node.mjs";
import { deliverText } from "./outbox.mjs";
import { toPeerOptions, validateProfile } from "./profile.mjs";

export const KEY_FORMAT = "decent-peer-tox-keypair-v1";
const HEX32 = /^[0-9a-fA-F]{64}$/;
// SDK files beside keyFile, by meshState key.
const STATE_FILES = {
  friends: "peer.save.friends.json",
  delivered: "peer.save.friends.json.delivered.json",
  mailbox: "peer.save.mailbox.json",
  announceKey: "announce-data-key.json",
};
const MAX_EVENTS = 2000;
// The SDK remembers up to 20,000 delivered-message ids for 30 days (duplicate
// resend guard). Carried in meshState that would grow peer.save past the
// session API's body cap; the newest DELIVERED_KEEP ids are plenty to catch
// resends of what arrived lately.
export const DELIVERED_KEEP = 2000;
// Events the owner would miss if the session ended (status changes are not counted).
const COUNTED = new Set(["message", "friend-request"]);
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");

/** The X25519 (Tox/NaCl box) public key of a 32-byte secret key. */
export function publicKeyOf(secretKey) {
  const der = Buffer.concat([X25519_PKCS8, secretKey]);
  try {
    return createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);
  } finally { der.fill(0); }
}

/** The SDK's delivered-id file ({"v":2,"ids":[[id, sec], ...]}, oldest first) cut to the newest `keep`. */
export function trimDelivered(text, keep = DELIVERED_KEEP) {
  if (typeof text !== "string") return text;
  let o;
  try { o = JSON.parse(text); } catch { return undefined; }   // unreadable: drop it rather than carry it
  if (!o || !Array.isArray(o.ids) || o.ids.length <= keep) return text;
  return JSON.stringify({ ...o, ids: o.ids.slice(-keep) });
}

/**
 * Parse a peer.save blob (string or Buffer) into {publicKey (hex), keyPair (Buffers), state}.
 * Throws a message safe to show (never a key). The public key must be the one the
 * secret key gives.
 */
export function parseBlob(raw) {
  let o;
  try { o = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw)); } catch { throw new Error("not a peer.save: not JSON"); }
  if (!o || typeof o !== "object" || o.format !== KEY_FORMAT) throw new Error(`not a peer.save: format must be ${KEY_FORMAT}`);
  if (!HEX32.test(o.publicKey ?? "") || !HEX32.test(o.secretKey ?? "")) throw new Error("not a peer.save: publicKey and secretKey must be 32 bytes of hex");
  const keyPair = { publicKey: Buffer.from(o.publicKey, "hex"), secretKey: Buffer.from(o.secretKey, "hex") };
  delete o.secretKey;   // the string itself cannot be wiped; drop the reference
  let derived;
  try { derived = publicKeyOf(keyPair.secretKey); } catch { derived = null; }
  if (!derived || !derived.equals(keyPair.publicKey)) {
    keyPair.secretKey.fill(0);
    throw new Error("not a peer.save: publicKey is not the public key of secretKey");
  }
  const st = o.meshState && typeof o.meshState === "object" && !Array.isArray(o.meshState) ? o.meshState : {};
  return { publicKey: o.publicKey.toLowerCase(), keyPair, state: st };
}

function wipe(dir) {
  // Overwrite before unlinking: on tmpfs the pages are freed anyway, elsewhere
  // (tests on macOS) it keeps the old content from lingering in free blocks.
  // Never through a symlink: only regular files this folder holds.
  for (const f of Object.values(STATE_FILES)) {
    const p = join(dir, f);
    try { const st = lstatSync(p); if (st.isFile()) writeFileSync(p, Buffer.alloc(st.size)); } catch {}
  }
  try { if (!lstatSync(dir).isDirectory()) return; } catch { return; }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * @param {object} o
 * @param {string|Buffer} [o.blob]   the client's peer.save, or
 * @param {object} [o.parsed]        parseBlob() of it (its keyPair is taken over and wiped at stop)
 * @param {string} o.scratchRoot     RAM-backed folder for the SDK's state files
 * @param {object[]} o.bootstrapNodes
 * @param {object[]} o.expressNodes
 * @param {(m:string)=>void} [o.log]
 * @param {boolean} [o.tcpOnly]
 */
export function createMemoryIdentity({ blob, parsed, scratchRoot, bootstrapNodes, expressNodes, log = () => {}, tcpOnly = false }) {
  const { publicKey, keyPair, state } = parsed ?? parseBlob(blob);
  let profile = state.profile && typeof state.profile === "object" ? state.profile : {};
  if (validateProfile(profile).length) profile = {};
  let dir = null, peer = null, stopped = false, joined = false, sdk = null;
  const events = [];   // {seq, ts, type, ...}, not yet acknowledged
  let seq = 0, overflow = 0;
  const waiters = new Set();
  const push = (e) => {
    events.push({ seq: ++seq, ts: new Date().toISOString(), ...e });
    if (events.length > MAX_EVENTS) {
      const cut = events.splice(0, events.length - MAX_EVENTS);
      overflow += cut.filter((x) => COUNTED.has(x.type)).length;
    }
    for (const w of waiters) w();
    waiters.clear();
  };

  async function start() {
    sdk = await loadSdk();
    dir = mkdtempSync(join(scratchRoot, "s-"));   // mode 0700
    for (const [k, f] of Object.entries(STATE_FILES)) {
      const v = k === "delivered" ? trimDelivered(state[k]) : state[k];
      if (typeof v === "string") writeFileSync(join(dir, f), v, { mode: 0o600 });
    }
    peer = await sdk.Peer.create({
      keyPair, keyFile: join(dir, "peer.save"), bootstrapNodes, expressNodes, tcpOnlyBootstrap: tcpOnly,
      compatibilityMode: "legacy", debugLabel: "session", ...toPeerOptions(profile, "agent"),
    });
    peer.onText((m) => push({ type: "message", from: m.pubkey, text: m.text, via: m.via ?? "online" }));
    peer.onFriendRequest((r) => {
      const e = { type: "friend-request", from: r.userid ?? r.pubkey, hello: r.hello ?? "" };
      if (r.name) e.name = r.name;
      if (r.description) e.description = r.description;
      if (Number.isInteger(r.punkId)) e.punkId = r.punkId;
      push(e);
    });
    peer.onFriendConnection?.((ev) => push({ type: "friend-status", userid: ev.pubkey, status: ev.status }));
    await peer.start();
    if (stopped) return;
    log(`session identity ${peer.userid()} started`);
    // Express first, so mail is pulled while the join runs (as node.mjs mailbox-only mode).
    if (expressNodes.length && typeof peer._testStartExpressLoops === "function") peer._testStartExpressLoops();
    (async () => {
      for (let i = 1; !stopped; i++) {
        try { await peer.joinNetwork(); break; }
        catch (e) { if (stopped) return; log(`session ${peer.userid().slice(0, 8)}: join attempt ${i} failed (${e.message}); retrying in 10 s`); await new Promise((r) => setTimeout(r, 10_000)); }
      }
      if (stopped) return;
      for (let i = 0; i < 3 && !stopped; i++) { try { if ((await peer.announceSelf(45000)).length) break; } catch {} }
      if (stopped) return;
      joined = true;
      push({ type: "joined" });
    })();
  }

  const friendsView = () => {
    try {
      return peer.friends().map((f) => ({ userid: f.pubkey, address: f.address, name: f.name ?? "", description: f.description ?? "",
        status: f.status, ...(f.punkId != null ? { punkId: f.punkId } : {}), ...(f.protoVersion != null ? { protoVersion: f.protoVersion } : {}) }));
    } catch { return []; }
  };
  const status = () => ({
    userid: peer?.userid() ?? null, address: peer?.address() ?? null, joined,
    express: (() => { try { return (peer.expressHealth?.() ?? []).map((h) => ({ node: h.node, ok: h.fails === 0 && h.lastOkMs > 0 })); } catch { return []; } })(),
    profile: (() => { try { const u = peer.userInfo(); return { name: u.name, description: u.description, avatar: u.punkId ?? null }; } catch { return null; } })(),
  });

  /** Events after `since`, waiting up to `ms` for one. Ends early when the identity stops. */
  async function poll(since, ms) {
    const after = () => events.filter((e) => e.seq > since);
    if (!after().length && !stopped) {
      await new Promise((r) => {
        const t = setTimeout(done, ms);
        function done() { clearTimeout(t); waiters.delete(done); r(); }
        waiters.add(done);
      });
    }
    // Acknowledged events are dropped: `since` says the client has them.
    while (events.length && events[0].seq <= since) events.shift();
    return { events: after(), next: seq };
  }

  const toUserid = (s) => { try { return sdk.carrierIdFromAddress(s); } catch { return s; } };
  const actions = {
    send: (to, text, deliveryId) => deliverText({ peer, to: toUserid(String(to)), text: String(text ?? ""), deliveryId, hasExpress: expressNodes.length > 0, log }),
    friend: async (address, hello) => { await peer.sendFriendRequest(String(address), String(hello ?? "hello")); return "dispatched"; },
    accept: async (userid) => { await peer.acceptFriendRequest(toUserid(String(userid))); return "accepted"; },
    profile: (p) => {
      const errs = validateProfile(p ?? {});
      if (errs.length) throw Object.assign(new Error(errs.join("; ")), { permanent: true });
      profile = { ...profile, ...p };
      const o = toPeerOptions(profile, "agent");
      peer.setUserInfo({ name: o.nickname, description: o.statusMessage, punkId: o.punkId ?? null });
      return "applied";
    },
  };

  /** Messages and friend requests the owner has not acknowledged yet (plus any cut by the event cap). */
  /** End any held poll now (its answer goes out at once). */
  const wake = () => { for (const w of waiters) w(); waiters.clear(); };
  const unread = () => events.filter((e) => COUNTED.has(e.type)).length + overflow;

  /** Stop the identity, wipe its scratch folder; with `keep`, return the new meshState (no key). */
  async function stop({ keep = true } = {}) {
    if (stopped) return null;
    stopped = true;
    for (const w of waiters) w();
    waiters.clear();
    try { await peer?.stop(); } catch (e) { log(`session stop: ${e.message}`); }
    let out = null;
    if (keep && dir) {
      const meshState = { v: 1, savedAt: new Date().toISOString(), profile };
      for (const [k, f] of Object.entries(STATE_FILES)) {
        try { meshState[k] = readFileSync(join(dir, f), "utf8"); } catch { if (typeof state[k] === "string") meshState[k] = state[k]; }
        if (k === "delivered") { meshState[k] = trimDelivered(meshState[k]); if (meshState[k] === undefined) delete meshState[k]; }
      }
      out = meshState;
    }
    if (dir) wipe(dir);
    events.length = 0;
    keyPair.secretKey.fill(0);
    return out;
  }

  return { publicKey, start, stop, poll, status, friends: friendsView, actions, unread, wake, get stopped() { return stopped; }, get dir() { return dir; } };
}
