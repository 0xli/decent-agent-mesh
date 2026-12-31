#!/usr/bin/env node
// host.mjs — one process, many identities. Each identity is a home folder with
// its own keypair, friends, allow.txt, inbox/outbox, profile and config, run by
// the same code as the one-identity daemon (node.mjs), each with its own Peer
// (own UDP socket, relays and friend store).
//
// Host folder (MESH_HOST_DIR, default ~/.decent-mesh-host):
//   identities.json -> what should run, written by `mesh host add|remove` and
//                      `mesh --id <name> start|stop`:
//                      {"identities": {"<name>": {"home": "<dir>", "enabled": true, "web": <port>?}}}
//                      Read every second; changes apply live (an identity starts or stops
//                      alone, the others are not touched).
//   host.json       <- what runs: {pid, dir, ts, identities: {<name>: {home, state, userid, ...}}}
//   host.pid        <- pid of the host (one host per folder)
//   host.log        <- every identity's log lines, prefixed [name] (`mesh host start` sends stdout here)
// In each hosted home:
//   peerd.host      <- {pid, host, name} while this host runs it: the one-identity daemon and
//                      other hosts refuse the home, as they refuse a live peerd.pid
//   hosted.json     <- {host, name}: the home belongs to this host, so `mesh` with
//                      DECENT_PEER_HOME=<home> stops/starts it here, not with a signal
//   peerd.log       <- this identity's own log lines
//   status.json     <- as from peerd, with "host": {pid, dir, name} instead of "pid"
//
// Isolation: every identity runs in its own AsyncLocalStorage context, so an
// uncaught error is traced to the identity whose callback threw. That identity
// alone is stopped and started again (back-off 5 s doubling to 5 min); the rest
// keep running. An error no identity can be named for is logged, not fatal.
// What is still shared: the event loop (a blocking identity delays all) and the
// memory of the process.
//
// Session API (sessions.mjs), with MESH_SESSIONS=<host>:<port>: identities that
// live only in memory, for clients that can make plain HTTPS requests and nothing
// else. Each runs while its owner polls and goes back to the owner at the end;
// none is written to identities.json, host.json or any file. An identity runs
// once: a session is refused for a keypair a home identity runs here, and a home
// identity is held while a session runs its keypair.
//   MESH_SESSIONS          127.0.0.1:<port> (loopback only; Caddy in front sets X-Real-IP)
//   MESH_SESSION_SCRATCH   RAM folder in which the host makes its private 0700 folder for the
//                          SDK's state files (default /dev/shm; must be tmpfs/ramfs unless
//                          MESH_SESSION_SCRATCH_DISK=1, tests only)
//   MESH_SESSIONS_ALLOW_SWAP=1  start although /proc/swaps lists swap (keys could be paged out)
//   MESH_SESSION_IDLE_MS (90000), MESH_SESSION_HOLD_MS (900000: idle sessions with unread
//   events are kept this long), MESH_SESSION_MAX (20), MESH_SESSION_MAX_PER_IP (3),
//   MESH_SESSION_OPENS_PER_MIN (10 per address), MESH_SESSION_ACTIONS_PER_MIN (30 per session)
//   MESH_SESSION_NETWORK   JSON {bootstrapNodes, expressNodes} instead of the defaults (tests)
// Run it with core dumps off (deploy/mesh-sessions.service has LimitCORE=0).
//
// No packet, packet ID or friend rule changes here: each identity keeps its own
// keypair and auto-accepts only its own allow.txt.
import { checkStartupLock } from "./backup.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { alive, createNode, DEFAULT_BOOTSTRAPS, EXPRESS_FALLBACK, homeHolder, loadSdk, readServers } from "./node.mjs";

export const DEFAULT_HOST_DIR = join(homedir(), ".decent-mesh-host");
const HOST = resolve(process.env.MESH_HOST_DIR || DEFAULT_HOST_DIR);
const H = (f) => join(HOST, f);
const now = () => new Date().toISOString();
const say = (m) => console.log(`[${now()}] host: ${m}`);
const writeJson = (path, o) => { const tmp = `${path}.tmp-${process.pid}`; writeFileSync(tmp, JSON.stringify(o, null, 2)); renameSync(tmp, path); };

mkdirSync(HOST, { recursive: true, mode: 0o700 });
// Every file the host creates (keys, friend stores, inboxes) is this user's only.
process.umask(0o077);
// One host per folder.
try {
  const other = Number(readFileSync(H("host.pid"), "utf8"));
  if (other && other !== process.pid && alive(other)) { console.error(`a mesh host is already running for ${HOST} (pid ${other}); not starting a second one`); process.exit(3); }
} catch { /* no pid file */ }
writeFileSync(H("host.pid"), String(process.pid));
process.on("exit", (code) => {
  try { if (Number(readFileSync(H("host.pid"), "utf8")) === process.pid) unlinkSync(H("host.pid")); } catch {}
  try { say(`process exit code=${code}`); } catch {}
});

const als = new AsyncLocalStorage();
/** name -> {name, home, gen, node, state, error, restarts, streak, retryAt, since, pub, busy} */
const recs = new Map();
const HOSTED = (name) => ({ pid: process.pid, dir: HOST, name });

function identityLog(name, home) {
  return (m) => {
    const line = `[${now()}] ${m}`;
    try { appendFileSync(join(home, "peerd.log"), line + "\n"); } catch {}
    console.log(`[${now()}] [${name}] ${m}`);
  };
}

let lastCfg = {};
let cfgWarned = null;
function readConfig() {
  try {
    if (!existsSync(H("identities.json"))) return (lastCfg = {});
    const c = JSON.parse(readFileSync(H("identities.json"), "utf8"));
    const ids = c && typeof c.identities === "object" && c.identities ? c.identities : {};
    cfgWarned = null;
    return (lastCfg = ids);
  } catch (e) {
    // A half-written or broken file: keep what was read last, say so once.
    if (cfgWarned !== e.message) { say(`identities.json unreadable (${e.message}); keeping the last good list`); cfgWarned = e.message; }
    return lastCfg;
  }
}

const realHome = (h) => { try { return realpathSync(h); } catch { return resolve(h); } };
const publicKeyOf = (home) => { try { return JSON.parse(readFileSync(join(home, "peer.save"), "utf8")).publicKey?.toLowerCase() ?? null; } catch { return null; } };
const releaseLock = (home) => { try { if (JSON.parse(readFileSync(join(home, "peerd.host"), "utf8")).pid === process.pid) unlinkSync(join(home, "peerd.host")); } catch {} };

function hold(rec, why, ms) {
  if (rec.error !== why) identityLog(rec.name, rec.home)(`not started: ${why}`);
  rec.state = "blocked"; rec.error = why; rec.retryAt = Date.now() + ms;
}

async function launch(rec, entry) {
  const home = realHome(resolve(HOST, entry.home));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  rec.home = home;
  await checkStartupLock(home);
  // The same identity must never run twice in this process: same folder, or the same keypair in two folders.
  for (const o of recs.values()) {
    if (o === rec || !o.node) continue;
    if (o.home === home) return hold(rec, `same home as identity "${o.name}" (${home})`, 30_000);
    const pk = publicKeyOf(home);
    if (pk && o.pub === pk) return hold(rec, `same keypair as identity "${o.name}" (${o.home})`, 30_000);
  }
  const holder = homeHolder(home);
  if (holder) return hold(rec, holder, 30_000);
  { const pk = publicKeyOf(home); if (pk && sessionsApi?.hosts(pk)) return hold(rec, "an HTTPS session runs this keypair now", 30_000); }
  writeJson(join(home, "peerd.host"), { pid: process.pid, host: HOST, name: rec.name, ts: now() });
  writeJson(join(home, "hosted.json"), { host: HOST, name: rec.name });
  const gen = ++rec.gen;
  const log = identityLog(rec.name, home);
  rec.pub = publicKeyOf(home);
  rec.node = createNode({ home, name: entry.agentName || rec.name, log, webPort: entry.web || null, hosted: HOSTED(rec.name) });
  rec.state = "starting"; rec.error = null; rec.since = now();
  log(`starting (hosted by ${HOST}, pid ${process.pid})`);
  als.run({ name: rec.name, gen }, () => {
    rec.node.start().then(() => {
      if (gen !== rec.gen || !rec.node || rec.node.stopped) return;
      rec.pub = publicKeyOf(home);
      rec.state = "running"; rec.streak = 0;
      // Test hook (like peer's DECENT_FAULT_*): one uncaught error in this identity's context.
      if (process.env.DECENT_FAULT_HOST_THROW === rec.name && gen === 1) setTimeout(() => { throw new Error(`fault injection: DECENT_FAULT_HOST_THROW=${rec.name}`); }, 1000);
    }, (err) => crash(rec, gen, err));
  });
}

async function crash(rec, gen, err) {
  if (!rec || gen !== rec.gen || !rec.node) { say(`late error from a stopped run of "${rec?.name}": ${err?.stack ?? err}`); return; }
  const log = identityLog(rec.name, rec.home);
  const node = rec.node;
  rec.streak++; rec.restarts++;
  const wait = Math.min(5000 * 2 ** (rec.streak - 1), 300_000);
  log(`CRASH (this identity only; ${recs.size - 1} other(s) not affected): ${err?.stack ?? err}`);
  log(`restarting in ${wait / 1000} s`);
  rec.state = "failed"; rec.error = String(err?.message ?? err).split("\n")[0]; rec.retryAt = Date.now() + wait;
  rec.gen++; rec.busy = true;
  try { await node.stop(); } catch {}
  releaseLock(rec.home);
  rec.node = null; rec.busy = false;
}

async function stopRec(rec, why) {
  if (!rec.node || rec.busy) return;
  const node = rec.node;
  rec.busy = true; rec.gen++;
  rec.state = "stopping";
  identityLog(rec.name, rec.home)(`stopping (${why})`);
  try { await node.stop(); } catch {}
  releaseLock(rec.home);
  rec.node = null; rec.busy = false;
  rec.state = "stopped"; rec.error = null; rec.since = now();
  identityLog(rec.name, rec.home)("stopped");
}

const VALID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
let shuttingDown = false;
function reconcile() {
  if (shuttingDown) return;
  const cfg = readConfig();
  for (const [name, rec] of recs) {
    const e = cfg[name];
    const want = e && e.enabled !== false && typeof e.home === "string";
    if (rec.node && (!want || realHome(resolve(HOST, e.home)) !== rec.home)) stopRec(rec, !e ? "removed from identities.json" : !want ? "disabled" : "home changed");
    if (!e && !rec.node && !rec.busy) recs.delete(name);
  }
  for (const [name, e] of Object.entries(cfg)) {
    if (!VALID.test(name)) continue;
    let rec = recs.get(name);
    if (!rec) {
      rec = { name, home: typeof e?.home === "string" ? realHome(resolve(HOST, e.home)) : null, gen: 0, node: null, state: "stopped", error: null, restarts: 0, streak: 0, retryAt: 0, since: now(), pub: null, busy: false };
      recs.set(name, rec);
    }
    if (!e || typeof e.home !== "string") { rec.state = "blocked"; rec.error = "no home in identities.json"; continue; }
    if (e.enabled === false) { if (!rec.node && !rec.busy && rec.state !== "stopped") { rec.state = "stopped"; rec.error = null; } continue; }
    if (rec.node || rec.busy) continue;
    if ((rec.state === "failed" || rec.state === "blocked") && Date.now() < rec.retryAt) continue;
    rec.busy = true;
    launch(rec, e).catch(err => hold(rec, `cannot start: ${err?.message ?? err}`, 30_000)).finally(() => { rec.busy = false; });
  }
  writeHostStatus();
}

let lastWritten = "", lastWriteAt = 0;
function writeHostStatus(force = false) {
  const ids = {};
  for (const [name, r] of recs) {
    ids[name] = { home: r.home, state: r.state, userid: r.node?.userid() ?? null, address: r.node?.address() ?? null,
      joined: r.node?.joined ?? false, restarts: r.restarts, since: r.since,
      ...(r.error ? { error: r.error } : {}), ...(r.state === "failed" || r.state === "blocked" ? { retryAt: new Date(r.retryAt).toISOString() } : {}) };
  }
  const body = JSON.stringify(ids);
  if (!force && body === lastWritten && Date.now() - lastWriteAt < 10_000) return;
  lastWritten = body; lastWriteAt = Date.now();
  try { writeJson(H("host.json"), { pid: shuttingDown ? null : process.pid, dir: HOST, ts: now(), identities: ids }); } catch {}
}

// Uncaught errors: named by the identity whose callback threw. UDP send errors on a host with no
// UDP egress are harmless (the TCP relays carry the traffic), as in peerd.
const UDP_SEND_ERRORS = new Set(["ENETUNREACH", "EPERM", "EACCES", "ENETDOWN", "EHOSTUNREACH"]);
let udpSendErrors = 0;
process.on("uncaughtException", (e) => {
  if (e?.syscall === "send" && UDP_SEND_ERRORS.has(e?.code)) {
    if (udpSendErrors++ % 100 === 0) say(`udp send failed (${e.code}); ignored, ${udpSendErrors} so far — no UDP egress? see tcpOnlyBootstrap`);
    return;
  }
  const ctx = als.getStore();
  if (ctx?.session && sessionsApi) { sessionsApi.crash(ctx.session, e); return; }
  const rec = ctx && recs.get(ctx.name);
  if (rec) { crash(rec, ctx.gen, e); return; }
  say(`uncaughtException (no identity to blame; every identity keeps running): ${e?.stack ?? e}`);
});
process.on("unhandledRejection", (e) => {
  const ctx = als.getStore();
  const line = `unhandledRejection: ${e?.message ?? e}`;
  if (ctx && recs.get(ctx.name)?.home) identityLog(ctx.name, recs.get(ctx.name).home)(line); else say(line);
});

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(tick);
  if (sessionsApi) { say(`ending ${sessionsApi.sessions.size} HTTPS session(s); their updates since the last DELETE are lost`); try { sessionsSrv?.close(); await sessionsApi.close(); } catch {} }
  say(`stopping ${[...recs.values()].filter((r) => r.node).length} identit(ies)`);
  await Promise.all([...recs.values()].map(async (r) => {
    const node = r.node;
    if (!node) return;
    r.gen++;
    try { await node.stop(); } catch {}
    releaseLock(r.home);
    r.node = null; r.state = "stopped";
    identityLog(r.name, r.home)("stopped (host stopped)");
  }));
  writeHostStatus(true);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await loadSdk();
say(`mesh host ${HOST} (pid ${process.pid}); identities from ${H("identities.json")}`);

let sessionsApi = null, sessionsSrv = null;
if (process.env.MESH_SESSIONS) {
  const { createSessions, serveSessions, LOOPBACK_HOSTS } = await import("./sessions.mjs");
  const m = /^(?:\[?(.+?)\]?:)?(\d+)$/.exec(process.env.MESH_SESSIONS);
  if (!m) { console.error(`MESH_SESSIONS must be <host>:<port> or <port>, not "${process.env.MESH_SESSIONS}"`); process.exit(2); }
  if (m[1] && !LOOPBACK_HOSTS.has(m[1])) { console.error(`MESH_SESSIONS must listen on loopback (127.0.0.1, ::1, localhost), not ${m[1]}: put Caddy in front`); process.exit(2); }
  const env = process.env;
  const network = async () => {
    if (env.MESH_SESSION_NETWORK) return JSON.parse(env.MESH_SESSION_NETWORK);
    const { data } = await readServers();
    const express = (data.expressNodes ?? []).map((n) => ({ host: n.ipv4 ?? n.host, port: Number(n.port), pk: n.publicKey ?? n.pk })).filter((n) => n.host && n.port && n.pk);
    return { bootstrapNodes: DEFAULT_BOOTSTRAPS.map((n) => ({ ...n })), expressNodes: express.length ? express : EXPRESS_FALLBACK };
  };
  try {
    sessionsApi = createSessions({
      scratchParent: env.MESH_SESSION_SCRATCH || "/dev/shm",
      allowDiskScratch: env.MESH_SESSION_SCRATCH_DISK === "1",
      allowSwap: env.MESH_SESSIONS_ALLOW_SWAP === "1",
      network,
      isHosted: (pk) => [...recs.values()].some((r) => r.node && r.pub === pk),
      idleMs: Number(env.MESH_SESSION_IDLE_MS || 90_000),
      holdMs: Number(env.MESH_SESSION_HOLD_MS || 15 * 60_000),
      maxSessions: Number(env.MESH_SESSION_MAX || 20),
      maxPerIp: Number(env.MESH_SESSION_MAX_PER_IP || 3),
      opensPerMinute: Number(env.MESH_SESSION_OPENS_PER_MIN || 10),
      actionsPerMinute: Number(env.MESH_SESSION_ACTIONS_PER_MIN || 30),
      openDelayMs: Number(env.MESH_SESSION_TEST_OPEN_DELAY_MS || 0),
      log: (msg) => say(msg),
      wrap: (id, fn) => als.run({ session: id }, fn),
    });
    sessionsSrv = await serveSessions(sessionsApi, { host: m[1] || "127.0.0.1", port: Number(m[2]) });
    say(`HTTPS session API on http://${m[1] || "127.0.0.1"}:${m[2]}/session (put TLS in front of it)`);
  } catch (e) { console.error(`session API not started: ${e.message}`); process.exit(2); }
}
reconcile();
const tick = setInterval(reconcile, 1000);
