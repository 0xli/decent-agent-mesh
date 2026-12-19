// sessions.mjs — HTTPS long-poll session API: run an identity whose owner can
// only make plain HTTPS requests (a Gemini sandbox, 2026-12-18), in memory, for
// as long as the owner keeps polling. Served by the mesh host (host.mjs, with
// MESH_SESSIONS=<host>:<port>) behind the TLS front (Caddy) on the bridge name.
//
//   POST   /session                 body: the client's peer.save -> {session, userid, address, idleMs, pollMs}
//   GET    /session/<id>?since=<n>  long-poll (<= pollMs): {events, next, status, friends}; n acknowledges events <= n
//   POST   /session/<id>/send       {to, text, deliveryId?}  -> {delivery}
//   POST   /session/<id>/friend     {to, hello?}             -> {delivery: "dispatched"}
//   POST   /session/<id>/accept     {userid}                 -> {delivery: "accepted"}
//   POST   /session/<id>/profile    {name?, description?, avatar?}
//   DELETE /session/<id>            -> the updated peer.save (friends, profile, SDK state); session ends
//
// A session with no request for idleMs (90 s) is dropped and its updated state
// is LOST: the client must DELETE to keep it. Event types: message,
// friend-request, friend-status, joined. Errors: {ok:false, error, retry}.
//
// The session id (24 random bytes) is the only credential. One session per
// identity: an identity already hosted here (a session, or a file identity of
// this host) is refused with 409. Caps: per client IP and in total.
// What the server holds: see memnode.mjs (secret key in memory only, SDK state
// on a RAM filesystem, nothing written to disk, no key in any log).
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createMemoryIdentity, parseBlob } from "./memnode.mjs";

const ID_RE = /^[A-Za-z0-9_-]{32}$/;
const MAX_BLOB = 4 << 20;
const MAX_JSON = 64 << 10;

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

/**
 * @param {object} o
 * @param {string} o.scratchRoot       RAM folder for the SDK state files (default /dev/shm/mesh-sessions)
 * @param {boolean} [o.allowDiskScratch] tests and dev machines without tmpfs
 * @param {() => Promise<{bootstrapNodes: object[], expressNodes: object[]}>} o.network
 * @param {(publicKeyHex: string) => boolean} [o.isHosted]  identity already run by this host?
 * @param {(id: string, fn: () => any) => any} [o.wrap]      run a session's code in its own context
 */
export function createSessions({
  scratchRoot = "/dev/shm/mesh-sessions", allowDiskScratch = false, network, isHosted = () => false,
  maxSessions = 200, maxPerIp = 3, idleMs = 90_000, pollMs = 20_000, log = () => {}, wrap = (_id, fn) => fn(),
} = {}) {
  mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  if (!onRamFs(scratchRoot) && !allowDiskScratch) {
    throw new Error(`${scratchRoot} is not on tmpfs/ramfs: session state would touch the disk. Use a RAM folder (MESH_SESSION_SCRATCH), or MESH_SESSION_SCRATCH_DISK=1 for tests only`);
  }
  // Folders left by a crash: the identities they belonged to are gone with the process.
  for (const d of readdirSync(scratchRoot)) rmSync(join(scratchRoot, d), { recursive: true, force: true });

  const sessions = new Map();   // id -> {id, ip, node, lastSeen, busy, userid}
  const byKey = new Map();      // publicKey hex -> id
  let opening = 0, totalOpened = 0, totalDropped = 0;

  const send = (res, code, o, type = "application/json") => {
    const body = Buffer.isBuffer(o) || typeof o === "string" ? Buffer.from(o) : Buffer.from(JSON.stringify(o));
    res.writeHead(code, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
    res.end(body);
  };
  const fail = (res, code, error, retry = false) => send(res, code, { ok: false, error, retry });
  const ipOf = (req) => {
    const peer = req.socket.remoteAddress || "";
    const fwd = req.headers["x-forwarded-for"];
    // Trust X-Forwarded-For only from the local front (Caddy).
    if (typeof fwd === "string" && fwd && /^(127\.|::1$|::ffff:127\.)/.test(peer)) return fwd.split(",")[0].trim();
    return peer;
  };
  const readBody = (req, limit) => new Promise((resolve, reject) => {
    const parts = []; let n = 0, over = false;
    req.on("data", (d) => { if (over) return; n += d.length; if (n > limit) { over = true; reject(Object.assign(new Error(`body over ${limit} bytes`), { code: 413 })); return; } parts.push(d); });
    req.on("end", () => { if (!over) resolve(Buffer.concat(parts)); });
    req.on("error", reject);
  });
  const readJson = async (req) => { try { return JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}"); } catch (e) { throw Object.assign(new Error(e.code === 413 ? e.message : "body is not JSON"), { code: e.code ?? 400 }); } };

  async function drop(s, why, keep) {
    if (!sessions.has(s.id)) return null;
    sessions.delete(s.id); byKey.delete(s.node.publicKey);
    const out = await s.node.stop({ keep });
    log(`session ${s.userid?.slice(0, 8) ?? "?"} ended (${why})${keep ? "" : "; its updated state is lost"} (${sessions.size} open)`);
    return out;
  }

  async function open(req, res) {
    let raw;
    try { raw = await readBody(req, MAX_BLOB); } catch (e) { return fail(res, e.code === 413 ? 413 : 400, e.message); }
    let parsed;
    try { parsed = parseBlob(raw); } catch (e) { return fail(res, 400, e.message); }
    if (byKey.has(parsed.publicKey) || isHosted(parsed.publicKey)) return fail(res, 409, "this identity is already hosted here: end that session first (or wait up to 90 s for an abandoned one)");
    const ip = ipOf(req);
    if (sessions.size + opening >= maxSessions) return fail(res, 503, "at capacity", true);
    if ([...sessions.values()].filter((x) => x.ip === ip).length >= maxPerIp) return fail(res, 429, `at most ${maxPerIp} sessions per address`);
    opening++;
    byKey.set(parsed.publicKey, "opening");
    let node;
    try {
      const net = await network();
      node = createMemoryIdentity({ blob: raw, scratchRoot, ...net, log });
      raw.fill(0);
      const id = randomBytes(24).toString("base64url");
      const s = { id, ip, node, lastSeen: Date.now(), busy: 0, userid: null };
      await wrap(id, () => node.start());
      s.userid = node.status().userid;
      sessions.set(id, s); byKey.set(node.publicKey, id);
      totalOpened++;
      log(`session ${s.userid.slice(0, 8)} opened (${sessions.size} open)`);
      send(res, 200, { ok: true, session: id, ...node.status(), friends: node.friends(), idleMs, pollMs,
        note: `Poll at least every ${Math.round(idleMs / 3000)} s. End with DELETE to get the updated peer.save back; a session left idle for ${idleMs / 1000} s is dropped and its updates are lost.` });
    } catch (e) {
      byKey.delete(parsed.publicKey);
      try { await node?.stop({ keep: false }); } catch {}
      fail(res, 500, `could not start the identity: ${e.message}`, true);
    } finally { opening--; }
  }

  async function act(s, verb, req, res) {
    let b;
    try { b = await readJson(req); } catch (e) { return fail(res, e.code === 413 ? 413 : 400, e.message); }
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
    const r = await s.node.poll(since, wait);
    if (gone || res.writableEnded) return;
    send(res, 200, { ok: true, ...r, status: s.node.status(), friends: s.node.friends() });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/session" || url.pathname === "/session/") {
      if (req.method !== "POST") return fail(res, 405, "POST your peer.save to open a session");
      return open(req, res);
    }
    const m = /^\/session\/([^/]+)(?:\/([a-z]+))?$/.exec(url.pathname);
    if (!m) return false;
    const s = ID_RE.test(m[1]) ? sessions.get(m[1]) : null;
    if (!s) { req.resume(); return fail(res, 404, "no such session (ended, or dropped after 90 s without a poll)"); }
    s.lastSeen = Date.now(); s.busy++;
    try {
      if (!m[2] && req.method === "GET") return await poll(s, url, res);
      if (!m[2] && req.method === "DELETE") {
        const out = await drop(s, "closed by the client", true);
        return out ? send(res, 200, out) : fail(res, 404, "no such session");
      }
      if (m[2] && req.method === "POST") return await act(s, m[2], req, res);
      return fail(res, 405, "GET to poll, POST /send|/friend|/accept|/profile, DELETE to end");
    } finally { s.busy--; s.lastSeen = Date.now(); }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) if (!s.busy && now - s.lastSeen > idleMs) { totalDropped++; drop(s, `no request for ${Math.round(idleMs / 1000)} s`, false); }
  }, Math.min(5_000, idleMs / 3));
  sweep.unref?.();

  return {
    /** Node http handler; returns false (without answering) for paths it does not own. */
    handle: (req, res) => handle(req, res).then((r) => r, (e) => { if (!res.headersSent) fail(res, 500, e.message); }),
    sessions,
    hosts: (publicKeyHex) => byKey.has(publicKeyHex),
    stats: () => ({ open: sessions.size, opening, totalOpened, totalDropped }),
    /** A session whose code threw: drop it (its state is lost). */
    crash: (id, err) => { const s = sessions.get(id); if (s) { log(`session ${s.userid?.slice(0, 8)} crashed: ${err?.message ?? err}`); drop(s, "crashed", false); } },
    async close() { clearInterval(sweep); await Promise.all([...sessions.values()].map((s) => drop(s, "server stopped", false))); },
  };
}

/** A standalone HTTP server for the session API on host:port. */
export async function serveSessions(sessionsApi, { host = "127.0.0.1", port = 8771 } = {}) {
  const srv = createServer(async (req, res) => {
    const r = await sessionsApi.handle(req, res);
    if (r === false && !res.headersSent) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); }
  });
  srv.requestTimeout = 0; // long polls
  await new Promise((r, j) => { srv.once("error", j); srv.listen(port, host, r); });
  return srv;
}
