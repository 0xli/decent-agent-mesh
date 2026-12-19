// sessions.mjs — HTTPS long-poll session API: run an identity whose owner can
// only make plain HTTPS requests (a Gemini sandbox, 2026-12-18), in memory, for
// as long as the owner keeps polling. Served by the mesh host (host.mjs, with
// MESH_SESSIONS=127.0.0.1:<port>) behind the TLS front (Caddy) on the bridge name.
//
// The session id is the only credential. It travels in a header, never in the
// URL, so access logs do not hold it:  Authorization: Session <id>
//
//   POST   /session            body: the client's peer.save -> {session, userid, address, idleMs, pollMs, lost?}
//   GET    /session?since=<n>  long-poll (<= pollMs): {events, next, status, friends}; n acknowledges events <= n
//   POST   /session/send       {to, text, deliveryId?}  -> {delivery}
//   POST   /session/friend     {to, hello?}             -> {delivery: "dispatched"}
//   POST   /session/accept     {userid}                 -> {delivery: "accepted"}
//   POST   /session/profile    {name?, description?, avatar?}
//   DELETE /session            -> {publicKey, userid, meshState}; the session ends. Never the
//                                 secret key: the client merges meshState into its own peer.save.
//
// A session with no request for idleMs (90 s) is dropped and its updated state
// is LOST: the client must DELETE to keep it. A session holding messages or
// friend requests the client has not acknowledged is kept up to holdMs (15 min)
// before that; when one is dropped anyway, the count is logged and reported in
// `lost` when that identity opens its next session (and in the 404 for the old id).
// Event types: message, friend-request, friend-status, joined.
// Errors: {ok:false, error, retry}.
//
// Abuse limits (checked before the body is read where they can be): opens per
// address per minute; one open in progress per address and a few in total; open
// sessions per address and in total; body size and read time; sends and friend
// requests per session per minute. IPv6 addresses count per /64. The address is
// X-Real-IP set by the local front (Caddy: header_up X-Real-IP {remote_host});
// X-Forwarded-For is ignored. The API listens on loopback only.
//
// One session per identity. The public key must be the secret key's
// (memnode.parseBlob), so a peer.save proves ownership. An open for an identity
// a session already runs therefore TAKES OVER that session (a client that
// crashed and starts again gets its unread events, not a lockout): the old id
// stops working (404 "taken over"), the running identity and its events stay,
// the state in the new peer.save is ignored (the running one is newer). Only
// an identity this host runs from a home folder, or one being opened right
// now, is refused with 409.
// What the server holds: see memnode.mjs (secret key in memory only, SDK state
// in a private RAM folder, nothing written to disk, no key in any log).
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryIdentity, parseBlob } from "./memnode.mjs";

const ID_RE = /^[A-Za-z0-9_-]{32}$/;
const MAX_JSON = 64 << 10;
const MINUTE = 60_000;
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Is `dir` on tmpfs/ramfs? Linux only (/proc/mounts); false elsewhere. */
export function onRamFs(dir) {
  try {
    const real = realpathSync(dir);
    let best = null;
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [, mnt, type] = line.split(" ");
      if (!mnt) continue;
      const m = mnt.replace(/\\040/g, " ");
      if ((real === m || real.startsWith(m.endsWith("/") ? m : `${m}/`)) && (!best || m.length > best.m.length)) best = { m, type };
    }
    return !!best && (best.type === "tmpfs" || best.type === "ramfs");
  } catch { return false; }
}

/** Active swap devices (Linux /proc/swaps); [] where there is no such file. */
export function swapsInUse() {
  try { return readFileSync("/proc/swaps", "utf8").split("\n").slice(1).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/\s+/)[0]); } catch { return []; }
}

/** The key an address is counted under: IPv4 as is, IPv6 by its /64. */
export function addressKey(addr) {
  let a = String(addr || "").trim();
  if (a.toLowerCase().startsWith("::ffff:") && isIP(a.slice(7)) === 4) a = a.slice(7);
  if (isIP(a) !== 6) return a;
  const [head, tail = ""] = a.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = a.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${full.slice(0, 4).map((x) => parseInt(x || "0", 16).toString(16)).join(":")}::/64`;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** A private folder (0700, ours, not a symlink) for this process under `parent`; old ones of dead hosts are removed. */
function privateScratch(parent, allowDisk, log) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const pst = lstatSync(parent);
  if (pst.isSymbolicLink() || !pst.isDirectory()) throw new Error(`${parent} must be a real folder, not a symlink`);
  if (!onRamFs(parent) && !allowDisk) {
    throw new Error(`${parent} is not on tmpfs/ramfs: session state would touch the disk. Use a RAM folder (MESH_SESSION_SCRATCH), or MESH_SESSION_SCRATCH_DISK=1 for tests only`);
  }
  const uid = process.getuid?.();
  // Folders a crashed host left: real folders of ours whose owner process is gone
  // (or with no owner.pid at all, if a host died between making it and writing that, after an hour).
  for (const n of readdirSync(parent)) {
    if (!n.startsWith("mesh-sessions-")) continue;
    const p = join(parent, n);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      let pid = null;
      try { pid = Number(readFileSync(join(p, "owner.pid"), "utf8")); } catch { if (Date.now() - st.mtimeMs < 3_600_000) continue; }
      if (pid && alive(pid)) continue;
      rmSync(p, { recursive: true, force: true });
      log(`removed ${p}, left by a host that is gone`);
    } catch {}
  }
  const root = mkdtempSync(join(parent, "mesh-sessions-"));
  chmodSync(root, 0o700);
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077)) throw new Error(`could not make a private folder in ${parent}`);
  writeFileSync(join(root, "owner.pid"), String(process.pid), { mode: 0o600, flag: "wx" });
  return root;
}

/**
 * @param {object} o
 * @param {string} [o.scratchParent]     RAM folder in which this process makes its private folder (default /dev/shm)
 * @param {boolean} [o.allowDiskScratch] tests and dev machines without tmpfs
 * @param {boolean} [o.allowSwap]        start even if swap is on (keys could be paged to disk)
 * @param {() => Promise<{bootstrapNodes: object[], expressNodes: object[]}>} o.network
 * @param {(publicKeyHex: string) => boolean} [o.isHosted]  identity already run by this host?
 * @param {(id: string, fn: () => any) => any} [o.wrap]      run a session's code in its own context
 */
export function createSessions({
  scratchParent = "/dev/shm", allowDiskScratch = false, allowSwap = false, network, isHosted = () => false,
  maxSessions = 20, maxPerIp = 3, maxOpening = 5, maxOpeningPerIp = 1, opensPerMinute = 10, actionsPerMinute = 30,
  maxBlob = 2 << 20, bodyMs = 10_000, idleMs = 90_000, holdMs = 15 * MINUTE, pollMs = 20_000, openDelayMs = 0,
  log = () => {}, wrap = (_id, fn) => fn(),
} = {}) {
  const swaps = swapsInUse();
  if (swaps.length && !allowSwap) throw new Error(`swap is on (${swaps.join(", ")}): session keys could be paged to disk. Turn swap off, or set MESH_SESSIONS_ALLOW_SWAP=1 to accept that`);
  try {
    const core = /^Max core file size\s+(\S+)/m.exec(readFileSync("/proc/self/limits", "utf8"))?.[1];
    if (core && core !== "0") log(`WARNING: core dumps are on (limit ${core}): a dump would write session keys to disk. Run with LimitCORE=0 or ulimit -c 0 (deploy/)`);
  } catch {}
  const scratchRoot = privateScratch(scratchParent, allowDiskScratch, log);
  log(`session scratch folder ${scratchRoot}`);

  const sessions = new Map();   // id -> {id, ip, node, lastSeen, busy, userid, acts[], held}
  const byKey = new Map();      // publicKey hex -> id | "opening"
  const opens = new Map();      // address -> [open attempt times]
  const openingBy = new Map();  // address -> opens in progress
  const lostByKey = new Map();  // publicKey hex -> {events, at, why}: told at that identity's next open
  const ended = new Map();      // old session id -> {why, lost, at}: told in the 404
  let opening = 0, totalOpened = 0, totalDropped = 0, orphaned = 0;

  const send = (res, code, o, extra = {}) => {
    const body = Buffer.from(JSON.stringify(o));
    res.writeHead(code, { "content-type": "application/json", "content-length": body.length, "cache-control": "no-store", ...extra });
    res.end(body);
  };
  const fail = (res, code, error, retry = false, extra) => send(res, code, { ok: false, error, retry }, extra);
  // Answer and close the connection: the rest of the body is never read.
  const refuse = (req, res, code, error, retry = false) => { fail(res, code, error, retry, { connection: "close" }); res.on("finish", () => req.destroy()); };
  const ipOf = (req) => {
    const peer = req.socket.remoteAddress || "";
    // Only the local front (Caddy) sets X-Real-IP; X-Forwarded-For is client-supplied and ignored.
    if (/^(127\.|::1$|::ffff:127\.)/.test(peer)) {
      const real = req.headers["x-real-ip"];
      if (typeof real === "string" && isIP(real.trim())) return addressKey(real.trim());
    }
    return addressKey(peer);
  };
  const readBody = (req, limit, ms = bodyMs) => new Promise((resolve, reject) => {
    const parts = []; let n = 0, done = false;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(t); if (err) { for (const p of parts) p.fill(0); reject(err); } else resolve(val); };
    const t = setTimeout(() => finish(Object.assign(new Error(`body not received within ${ms / 1000} s`), { code: 408 })), ms);
    req.on("data", (d) => { if (done) return; n += d.length; if (n > limit) return finish(Object.assign(new Error(`body over ${limit} bytes`), { code: 413 })); parts.push(d); });
    req.on("end", () => { if (done) return; const b = Buffer.concat(parts); for (const p of parts) p.fill(0); finish(null, b); });
    req.on("error", (e) => finish(e));
  });
  const readJson = async (req) => { try { return JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}"); } catch (e) { throw Object.assign(new Error(e.code ? e.message : "body is not JSON"), { code: e.code ?? 400 }); } };
  const remember = (map, k, v, max = 1000) => { map.delete(k); map.set(k, v); while (map.size > max) map.delete(map.keys().next().value); };

  async function drop(s, why, keep) {
    if (!sessions.has(s.id)) return null;
    sessions.delete(s.id); byKey.delete(s.node.publicKey);
    const lost = keep ? 0 : s.node.unread();
    const out = await s.node.stop({ keep });
    if (!keep) {
      remember(ended, s.id, { why, lost, at: Date.now() });
      if (lost) remember(lostByKey, s.node.publicKey, { events: lost, at: new Date().toISOString(), why });
    }
    log(`session ${s.userid?.slice(0, 8) ?? "?"} ended (${why})${keep ? "" : "; its updated state is lost"}${lost ? `; ${lost} unread message(s)/request(s) lost` : ""} (${sessions.size} open)`);
    return out;
  }

  async function open(req, res) {
    const ip = ipOf(req);
    const now = Date.now();
    const times = (opens.get(ip) ?? []).filter((t) => now - t < MINUTE);
    if (times.length >= opensPerMinute) { opens.set(ip, times); return refuse(req, res, 429, `at most ${opensPerMinute} session opens per address per minute`, true); }
    times.push(now); remember(opens, ip, times, 10_000);
    if (sessions.size + opening >= maxSessions || opening >= maxOpening) return refuse(req, res, 503, "at capacity", true);
    const mine = [...sessions.values()].filter((x) => x.ip === ip).length, inFlight = openingBy.get(ip) ?? 0;
    if (inFlight >= maxOpeningPerIp) return refuse(req, res, 429, "a session open from this address is already in progress", true);
    if (mine + inFlight >= maxPerIp) return refuse(req, res, 429, `at most ${maxPerIp} sessions per address`);
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBlob) return refuse(req, res, 413, `body over ${maxBlob} bytes`);

    let gone = false;
    res.on("close", () => { if (!res.writableFinished) gone = true; });
    opening++; openingBy.set(ip, inFlight + 1);
    let raw = null, parsed = null, node = null, claimed = false;
    try {
      try { raw = await readBody(req, maxBlob); } catch (e) { return refuse(req, res, e.code === 413 || e.code === 408 ? e.code : 400, e.message); }
      try { parsed = parseBlob(raw); } catch (e) { return fail(res, 400, e.message); } finally { raw.fill(0); }
      const running = byKey.get(parsed.publicKey);
      if (running === "opening" || isHosted(parsed.publicKey)) {
        parsed.keyPair.secretKey.fill(0);
        return fail(res, 409, running === "opening" ? "this identity is being opened right now: try again in a few seconds" : "this identity runs on this host from its own folder");
      }
      if (running && sessions.has(running)) {   // the owner again: take the running session over
        parsed.keyPair.secretKey.fill(0);
        const s = sessions.get(running);
        sessions.delete(s.id);
        remember(ended, s.id, { why: "taken over by a newer open of the same identity", lost: 0, at: Date.now() });
        s.id = randomBytes(24).toString("base64url");
        Object.assign(s, { ip, lastSeen: Date.now(), held: false });
        sessions.set(s.id, s); byKey.set(parsed.publicKey, s.id);
        s.node.wake();   // the old client's held poll ends (with a 404)
        if (gone) { orphaned++; return; }   // nobody has the new id: the idle sweep (and the unread hold) handle it as before
        const unread = s.node.unread();
        log(`session ${s.userid.slice(0, 8)} taken over by a new open (${unread} unread kept)`);
        return send(res, 200, { ok: true, session: s.id, takenOver: true, unread, ...s.node.status(), friends: s.node.friends(), idleMs, pollMs,
          note: `This identity was already running here: this open took that session over (${unread} unread event(s) kept; the state in the peer.save you sent was not used). The old session id no longer works. Send the id as "Authorization: Session <id>"; end with DELETE.` });
      }
      byKey.set(parsed.publicKey, "opening"); claimed = true;
      const net = await network();
      node = createMemoryIdentity({ parsed, scratchRoot, ...net, log });
      const id = randomBytes(24).toString("base64url");
      const s = { id, ip, node, lastSeen: Date.now(), busy: 0, userid: null, acts: [], held: false };
      await wrap(id, () => node.start());
      if (openDelayMs) await new Promise((r) => setTimeout(r, openDelayMs));
      s.userid = node.status().userid;
      sessions.set(id, s); byKey.set(node.publicKey, id); claimed = false;
      totalOpened++;
      if (gone) {   // the client gave up before the answer: nobody has the id
        orphaned++;
        await drop(s, "the client left before the open was answered", false);
        return;
      }
      const lost = lostByKey.get(node.publicKey);
      lostByKey.delete(node.publicKey);
      log(`session ${s.userid.slice(0, 8)} opened (${sessions.size} open)`);
      send(res, 200, { ok: true, session: id, ...node.status(), friends: node.friends(), idleMs, pollMs, ...(lost ? { lost } : {}),
        note: `Send the session id as "Authorization: Session <id>". Poll at least every ${Math.round(idleMs / 3000)} s. End with DELETE to get the updated state back; a session left idle for ${idleMs / 1000} s is dropped and its updates are lost.` });
    } catch (e) {
      if (claimed) byKey.delete(parsed.publicKey);
      if (node) { try { await node.stop({ keep: false }); } catch {} } else parsed?.keyPair.secretKey.fill(0);
      if (!res.headersSent) fail(res, 500, `could not start the identity: ${e.message}`, true);
    } finally {
      opening--;
      const n = (openingBy.get(ip) ?? 1) - 1;
      if (n > 0) openingBy.set(ip, n); else openingBy.delete(ip);
    }
  }

  async function act(s, verb, req, res) {
    const now = Date.now();
    s.acts = s.acts.filter((t) => now - t < MINUTE);
    if (s.acts.length >= actionsPerMinute) { req.resume(); return fail(res, 429, `at most ${actionsPerMinute} actions (send, friend, accept, profile) per minute`, true); }
    s.acts.push(now);
    let b;
    try { b = await readJson(req); } catch (e) { return refuse(req, res, [408, 413].includes(e.code) ? e.code : 400, e.message); }
    const a = s.node.actions;
    try {
      let delivery;
      if (verb === "send") {
        if (!b.to || typeof b.text !== "string") return fail(res, 400, "send needs {to, text}");
        delivery = await a.send(b.to, b.text, typeof b.deliveryId === "string" ? b.deliveryId.slice(0, 64) : undefined);
      } else if (verb === "friend") {
        if (!b.to) return fail(res, 400, "friend needs {to: <address>}");
        delivery = await a.friend(b.to, b.hello);
      } else if (verb === "accept") {
        if (!b.userid) return fail(res, 400, "accept needs {userid}");
        delivery = await a.accept(b.userid);
      } else if (verb === "profile") {
        const p = {};
        if (b.name !== undefined) p.name = b.name;
        if (b.description !== undefined) p.description = b.description;
        if (b.avatar !== undefined) p.avatar = b.avatar;
        delivery = a.profile(p);
      } else return fail(res, 404, `no such action: ${verb}`);
      send(res, 200, { ok: true, delivery });
    } catch (e) {
      const permanent = e?.permanent || /Not a friend|invalid|must decode|must be \d+ bytes|checksum|Not a valid peer key/i.test(e?.message ?? "");
      fail(res, permanent ? 422 : 503, e?.message ?? String(e), !permanent);
    }
  }

  async function poll(s, url, res) {
    const since = Number(url.searchParams.get("since") ?? 0);
    const wait = url.searchParams.get("wait") === "0" ? 0 : pollMs;
    if (!Number.isSafeInteger(since) || since < 0) return fail(res, 400, "since must be a number");
    let gone = false;
    res.on("close", () => { gone = true; });
    const myId = s.id;
    const r = await s.node.poll(since, wait);
    if (gone || res.writableEnded) return;
    if (s.id !== myId) return fail(res, 404, "session ended (taken over by a newer open of the same identity)");
    send(res, 200, { ok: true, ...r, status: s.node.status(), friends: s.node.friends() });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const m = /^\/session(?:\/([a-z]+))?\/?$/.exec(url.pathname);
    if (!m) {
      if (url.pathname.startsWith("/session/")) { req.resume(); return fail(res, 404, 'no such path: the session id goes in the header "Authorization: Session <id>", not in the URL'); }
      return false;
    }
    const auth = /^Session\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
    if (!auth) {
      if (!m[1] && req.method === "POST") return open(req, res);
      req.resume();
      const plainGet = !m[1] && req.method === "GET";
      return fail(res, plainGet ? 405 : 401, plainGet ? "POST your peer.save to open a session" : 'send the session id as "Authorization: Session <id>"');
    }
    const s = ID_RE.test(auth[1]) ? sessions.get(auth[1]) : null;
    if (!s) {
      req.resume();
      const e = ID_RE.test(auth[1]) ? ended.get(auth[1]) : null;
      return fail(res, 404, e ? `session ended (${e.why})${e.lost ? `; ${e.lost} unread message(s)/request(s) were lost` : ""}` : "no such session (ended, or dropped after 90 s without a poll)");
    }
    s.lastSeen = Date.now(); s.busy++;
    try {
      if (!m[1] && req.method === "GET") return await poll(s, url, res);
      if (!m[1] && req.method === "DELETE") {
        req.resume();
        const meshState = await drop(s, "closed by the client", true);
        return meshState ? send(res, 200, { ok: true, publicKey: s.node.publicKey, userid: s.userid, meshState }) : fail(res, 404, "no such session");
      }
      if (m[1] && req.method === "POST") return await act(s, m[1], req, res);
      req.resume();
      return fail(res, 405, "GET to poll, POST /session/send|friend|accept|profile, DELETE to end");
    } finally { s.busy--; s.lastSeen = Date.now(); }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, e] of ended) if (now - e.at > 60 * MINUTE) ended.delete(id);
    for (const [k, e] of lostByKey) if (now - Date.parse(e.at) > 24 * 60 * MINUTE) lostByKey.delete(k);
    for (const s of sessions.values()) {
      const idle = now - s.lastSeen;
      if (s.busy || idle <= idleMs) continue;
      const unread = s.node.unread();
      if (unread && idle < holdMs) {
        if (!s.held) { s.held = true; log(`session ${s.userid?.slice(0, 8)} idle, kept for its ${unread} unread message(s)/request(s) (up to ${Math.round(holdMs / MINUTE)} min)`); }
        continue;
      }
      totalDropped++;
      drop(s, `no request for ${Math.round(idle / 1000)} s`, false);
    }
  }, Math.min(5_000, idleMs / 3));
  sweep.unref?.();

  return {
    /** Node http handler; returns false (without answering) for paths it does not own. */
    handle: (req, res) => handle(req, res).then((r) => r, (e) => { if (!res.headersSent) fail(res, 500, e.message); }),
    sessions,
    scratchRoot,
    hosts: (publicKeyHex) => byKey.has(publicKeyHex),
    stats: () => ({ open: sessions.size, opening, totalOpened, totalDropped, orphaned }),
    /** A session whose code threw: drop it (its state is lost). */
    crash: (id, err) => { const s = sessions.get(id); if (s) { log(`session ${s.userid?.slice(0, 8)} crashed: ${err?.message ?? err}`); drop(s, "crashed", false); } },
    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.values()].map((s) => drop(s, "server stopped", false)));
      try { if (lstatSync(scratchRoot).isDirectory()) rmSync(scratchRoot, { recursive: true, force: true }); } catch {}
    },
  };
}

/** A standalone HTTP server for the session API on host:port. Loopback only: the TLS front proxies to it. */
export async function serveSessions(sessionsApi, { host = "127.0.0.1", port = 8771 } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(`the session API listens on loopback only (127.0.0.1, ::1, localhost), not ${host}: put the TLS front (Caddy) before it`);
  const srv = createServer(async (req, res) => {
    const r = await sessionsApi.handle(req, res);
    if (r === false && !res.headersSent) { req.resume(); res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); }
  });
  // Time to receive a whole request (headers and body); long polls are answered later and are not affected.
  srv.headersTimeout = 10_000;
  srv.requestTimeout = 15_000;
  await new Promise((r, j) => { srv.once("error", j); srv.listen(port, host, r); });
  return srv;
}
