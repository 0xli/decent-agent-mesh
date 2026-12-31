#!/usr/bin/env node
// session-client.mjs — `mesh start --via <url>`: run this identity through an
// HTTPS session (sessions.mjs on the bridge) instead of a local node, for hosts
// that allow plain HTTPS requests and nothing else (a Gemini sandbox).
//
// It sends <home>/peer.save to <url>/session once, then long-polls the session
// and keeps the same files the local daemon keeps, so every `mesh` command works
// unchanged: inbox.jsonl, requests.jsonl, friends.json, status.json, sent.jsonl
// (outbox.jsonl lines go out through the session, by the same outbox code).
// allow.txt auto-accepts, profile.json edits apply live.
//
// The session opens with the keypair from <home>/peer.save plus the state the
// last session left in <home>/peer.save.mesh.json (or, from a 0.4.3 home, the
// meshState field in peer.save).
//
// `mesh stop` (SIGTERM) ends the session; the server answers with the updated
// state (friends, profile, SDK state; never the key), which is written to
// <home>/peer.save.mesh.json (temp file, fsync, rename; mode 600). peer.save is
// not written, except once to take a 0.4.3 meshState field out of it (same
// atomic way, keypair only). A local `mesh start` later adds that state's
// friends to its own friend store (keyfile.mjs). Nothing is written unless the
// answer is for this identity and peer.save on disk still holds the key that was
// sent. The session id goes in the
// Authorization header, never in a URL. If this process is killed without that, the server drops
// the session after 90 s without a poll and the updates since start are lost
// (peer.save keeps what it had).
//
// Needs fetch (Node 18+). No WebSocket, no UDP, no raw TCP.
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkState, saveMeshState, secureFiles, sessionBlob, KEY_FORMAT, MESH_FILE } from "./keyfile.mjs";
import { scheduleBackups } from "./backup-scheduler.mjs";
import { checkStartupLock } from "./backup.mjs";
import { createOutbox, pinOutboxStart, OUTBOX_COMMANDS } from "./outbox.mjs";
import { watchProfile, readProfile, toUserInfo } from "./profile.mjs";

const HOME = process.env.DECENT_PEER_HOME;
const VIA = String(process.env.MESH_VIA || "").replace(/\/+$/, "");
if (!HOME || !VIA) { console.error("session-client: needs DECENT_PEER_HOME and MESH_VIA"); process.exit(2); }
const P = (f) => join(HOME, f);
const NAME = process.env.AGENT_NAME || "agent";
const now = () => new Date().toISOString();
const log = (m) => console.log(`[${now()}] ${m}`);
try { await checkStartupLock(HOME); } catch (e) { console.error(`not started: ${e.message}`); process.exit(1); }
const backupScheduler = scheduleBackups({ home: HOME, log });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = /\/session$/.test(VIA) ? VIA : `${VIA}/session`;
// Every file this process creates in the home is this user's only (mode 600).
process.umask(0o077);
secureFiles(HOME);

// The outbox starts after the session's first poll (up to 40 s); pin its start now,
// before `mesh start` returns, so a command written meanwhile is not taken for history.
pinOutboxStart(HOME, log);
writeFileSync(P("peerd.pid"), String(process.pid));
let session = null, next = 0, friends = [], last = null, stopping = false, outbox = null, profileWatch = null;
let myPublicKey = null;   // hex, from the peer.save sent at open

const writeStatus = (online, extra = {}) => {
  try {
    writeFileSync(P("status.json"), JSON.stringify({
      name: last?.profile?.name || NAME, address: last?.address ?? null, userid: last?.userid ?? null, online,
      joined: !!last?.joined, express: last?.express ?? [], profile: last?.profile ?? null, pid: process.pid,
      via: BASE, session: online,
      // No file calls over an HTTPS session: the command line refuses file commands here.
      commands: OUTBOX_COMMANDS.filter((t) => !["file", "inline-file", "send-file"].includes(t)),
      ...extra, ts: now(),
    }, null, 2));
  } catch {}
};
const writeFriends = () => {
  backupScheduler.observeFriends(friends.length);
  // The shape mesh and the web view read (pubkey = userid, as the SDK's records).
  try { writeFileSync(P("friends.json.tmp-" + process.pid), JSON.stringify(friends.map((f) => ({ pubkey: f.userid, userid: f.userid, address: f.address, name: f.name, description: f.description, status: f.status, ...(f.punkId != null ? { punkId: f.punkId } : {}) })), null, 2)); renameSync(P("friends.json.tmp-" + process.pid), P("friends.json")); } catch {}
};
const allow = () => existsSync(P("allow.txt")) ? readFileSync(P("allow.txt"), "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : [];

const auth = () => ({ authorization: `Session ${session}` });
async function call(method, path, body, ms = 30_000) {
  const r = await fetch(`${BASE}${path}`, {
    method, signal: AbortSignal.timeout(ms),
    headers: { ...auth(), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 404) throw Object.assign(new Error(j.error || "session gone"), { gone: true });
  if (!r.ok || j.ok === false) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, permanent: r.status === 422 });
  return j;
}

// The outbox's view of a peer, backed by the session. friends() leaves out
// protoVersion so the outbox hands every text to sendText(); the server then
// runs the same delivery logic (live with ACK, or Express) with the real peer.
const remotePeer = {
  friends: () => friends.map((f) => ({ pubkey: f.userid, userid: f.userid, status: f.status, name: f.name })),
  // Generous timeouts: a send may wait 20 s for an ACK and then post to Express; a friend
  // request before the session identity has joined waits for an announce first.
  sendText: async (to, text, opts = {}) => ({ delivery: (await call("POST", "/send", { to, text, deliveryId: opts.deliveryId }, 90_000)).delivery }),
  sendFriendRequest: async (to, hello) => { await call("POST", "/friend", { to, hello }, 90_000); },
  acceptFriendRequest: async (userid) => { await call("POST", "/accept", { userid }, 90_000); },
  setUserInfo: (info) => { call("POST", "/profile", { name: info.name, description: info.description, avatar: info.punkId ?? null }).catch((e) => log(`PROFILE not applied: ${e.message}`)); },
};

function onEvent(e) {
  if (e.type === "message") {
    appendFileSync(P("inbox.jsonl"), JSON.stringify({ ts: e.ts, from: e.from, text: e.text, via: e.via }) + "\n");
    log(`RECV ${e.from} (${e.via}): ${e.text}`);
  } else if (e.type === "friend-request") {
    const extra = {};
    for (const k of ["name", "description", "punkId"]) if (e[k] !== undefined) extra[k] = e[k];
    appendFileSync(P("requests.jsonl"), JSON.stringify({ ts: e.ts, from: e.from, hello: e.hello ?? "", ...extra }) + "\n");
    log(`FRIEND-REQ ${e.from} "${e.hello ?? ""}"`);
    if (allow().some((a) => e.from?.includes(a) || a.includes(e.from))) {
      remotePeer.acceptFriendRequest(e.from).then(() => log(`AUTO-ACCEPTED ${e.from}`), (err) => log(`accept failed: ${err.message}`));
    }
  } else if (e.type === "joined") log("session identity joined the network");
}

async function open() {
  const k = sessionBlob(HOME);
  if (!k) throw new Error(`${P("peer.save")} is not a ${KEY_FORMAT} key file`);
  myPublicKey = k.publicKey;
  const blob = k.blob;
  if (k.source) log(`session state from ${k.source}`);
  let r, j;
  try {
    r = await fetch(BASE, { method: "POST", body: blob, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { throw new Error(`cannot reach ${BASE}: ${e.cause?.code ?? e.message}`); }
  finally { blob.fill(0); }
  if (!r.ok || !j.session) throw new Error(`${BASE} answered ${r.status}: ${j.error ?? "no session"}`);
  session = j.session;
  last = j;
  if (j.takenOver) log(`TOOK OVER the session this identity already had on the bridge (left by a crashed or killed client); ${j.unread ?? 0} unread event(s) kept and fetched next`);
  if (j.lost) {
    log(`LOST while no session was open: ${j.lost.events} message(s)/friend request(s) of the previous session were not acknowledged before it was dropped and may be lost (${j.lost.why}, ${j.lost.at}); check with the sender`);
  }
  friends = Array.isArray(j.friends) ? j.friends : [];
  writeFriends();
  log(`session open at ${BASE} (userid ${j.userid}); ${j.note ?? ""}`);
  log(`address ${j.address}`);
  log(`userid  ${j.userid}`);
  writeStatus(true, j.lost ? { lost: j.lost } : {});
}

async function pollLoop() {
  let errors = 0;
  while (!stopping) {
    try {
      const j = await call("GET", `?since=${next}`, undefined, 40_000);
      errors = 0;
      for (const e of j.events) onEvent(e);
      next = j.next;
      last = { ...last, ...j.status };
      friends = j.friends ?? friends;
      writeFriends();
      writeStatus(true);
      // The outbox starts once the friend list is known, or a send queued before
      // the first poll would be refused as "Not a friend".
      if (!outbox && !stopping) startOutbox();
    } catch (e) {
      if (stopping) return;
      if (e.gone) {
        log("SESSION LOST: the server no longer has this session (no poll for 90 s, or it restarted). Updates since start are lost; peer.save is unchanged. Start again with mesh start --via.");
        writeStatus(false, { error: "session lost" });
        await shutdown(3, false);
        return;
      }
      errors++;
      log(`poll failed (${e.cause?.code ?? e.message}); retrying (${errors})`);
      await sleep(Math.min(1000 * errors, 10_000));
    }
  }
}

async function shutdown(code = 0, end = true) {
  if (stopping && end) return;
  stopping = true;
  backupScheduler.stop();
  try { outbox?.stop(); } catch {}
  try { profileWatch?.stop(); } catch {}
  if (end && session) {
    try {
      const r = await fetch(BASE, { method: "DELETE", headers: auth(), signal: AbortSignal.timeout(8000) });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status} ${text.slice(0, 120)}`);
      let j;
      try { j = JSON.parse(text); } catch { throw new Error("the answer is not JSON"); }
      if (String(j.publicKey ?? "").toLowerCase() !== myPublicKey) throw new Error("the answer is for another identity");
      if (!checkState(j.meshState)) throw new Error("the answer has no usable state");
      // Into peer.save.mesh.json, only if peer.save still holds the key that was sent.
      // peer.save is never moved aside: a failure anywhere here leaves it as it was.
      const { migrated } = saveMeshState(HOME, myPublicKey, j.meshState);
      log(`session ended; its state written to ${MESH_FILE}${migrated ? " (and the 0.4.3 meshState field taken out of peer.save, which now holds the keypair only)" : ""}`);
    } catch (e) {
      log(`could not keep the session's state (${e.message}); peer.save is unchanged (a bridge that did not answer drops the session within 90 s)`);
    }
  }
  writeStatus(false);
  try { if (Number(readFileSync(P("peerd.pid"), "utf8")) === process.pid) unlinkSync(P("peerd.pid")); } catch {}
  log(`process exit code=${code}`);
  process.exit(code);
}
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

try { await open(); }
catch (e) { log(`not started: ${e.message}`); writeStatus(false, { error: e.message }); try { unlinkSync(P("peerd.pid")); } catch {} process.exit(1); }

// profile.json (mesh profile ...) applies live, as with the local daemon.
try { const p = readProfile(HOME); if (Object.keys(p).length) remotePeer.setUserInfo(toUserInfo(p, NAME)); } catch {}
profileWatch = watchProfile({ home: HOME, peer: remotePeer, defaultName: NAME, log });

let toUserid = (s) => s;
try { const { carrierIdFromAddress } = await import("@decentnetwork/peer"); toUserid = (s) => { try { return carrierIdFromAddress(s); } catch { return s; } }; } catch {}
function startOutbox() {
  outbox = createOutbox({ peer: remotePeer, home: HOME, hasExpress: true, toUserid, log, name: NAME });
  outbox.start();
}
pollLoop();
