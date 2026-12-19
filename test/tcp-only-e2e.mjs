#!/usr/bin/env node
// Live check of TCP-only mode (feedback #79) on the public network.
//
//   node test/tcp-only-e2e.mjs [scratch-dir]      (npm run test:tcp-only)
//
// "cloud" runs with every UDP send failing ENETUNREACH (test/no-udp.mjs) and
// "tcpOnlyBootstrap": true; "home" is a normal agent. Expected:
//   - cloud joins (status joined:true) without a single UDP datagram,
//   - cloud befriends home, each sees the other online (a live session over the
//     TCP relays, not the Express mailbox),
//   - a message each way is ACKed live ("acked" in sent.jsonl).
// A control run without tcpOnlyBootstrap must stay joined:false (CONTROL=1).
// MESH_TEST_TCP=no33445: every TCP port but 33445; must join through the relays
//   that also listen on 3389 and deliver both ways. A live ACK is not required:
//   on 2026-12-06 the cloud->home message went by Express ("offline").
// MESH_TEST_TCP=443only: TCP on 443 only. No relay listens on 443, so cloud must
//   join through the HTTPS relay bridge (relay-bridge.mjs) and deliver both ways
//   live. With NO_BRIDGE=1 ("relayBridge": false) it must stay joined:false
//   (0.3.2 said joined:true here).
// MESH_TEST_TCP=443only LOCAL_BRIDGE=nows BRIDGE_SERVER=<decentlan-bridge>/server-v1.mjs:
//   this test runs that bridge on loopback behind a front proxy that answers 502
//   to every WebSocket upgrade and passes plain HTTP (like the Gemini sandbox
//   proxy, 2026-12-18). cloud's relayBridge points at the front, so its WebSocket
//   fails and it must join through the bridge's plain-HTTPS /relay (long-poll)
//   and deliver both ways live.
// MESH_TEST_TCP=connectproxy: no direct TCP at all; cloud has HTTPS_PROXY pointing
//   at a CONNECT proxy this test runs, and must join through the bridge via it.
// MESH_TEST_TCP=proxy: cloud gets only an intercepting proxy on 443/80 (like a
// Claude Code cloud sandbox); the bridge cannot get through it either, so it must
// say no relay is reachable and stay joined:false.
// Fresh identities in the scratch dir only; every daemon it starts is stopped.
import { spawn, execFileSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "mesh-tcponly-")));
const RUN = Date.now().toString(36);
const TCP_MODE = process.env.MESH_TEST_TCP ?? "";
const t0 = Date.now();
const say = (m) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const jsonl = (f) => read(f).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
async function until(what, cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await cond(); if (v) return v; await sleep(500); }
  throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
}

const agents = {
  cloud: { name: "cloud", noUdp: true, config: { tcpOnlyBootstrap: process.env.CONTROL !== "1", ...(process.env.NO_BRIDGE === "1" ? { relayBridge: false } : {}) } },
  home: { name: "home", noUdp: false, config: {} },
};
for (const a of Object.values(agents)) {
  a.home = join(ROOT, a.name);
  mkdirSync(a.home, { recursive: true, mode: 0o700 });
  if (a.home === join(process.env.HOME ?? "", ".decent-peer")) throw new Error("refusing to use ~/.decent-peer");
  a.f = (x) => join(a.home, x);
  writeFileSync(a.f("config.json"), JSON.stringify(a.config));
}
// connectproxy: an HTTP CONNECT proxy in this (unrestricted) process.
const proxied = new Set();
let PROXY_URL = "";
if (TCP_MODE === "connectproxy") {
  const srv = createServer((_q, r) => { r.writeHead(405); r.end(); });
  srv.on("connect", (req, cs, head) => {
    proxied.add(req.url);
    const [h, p] = req.url.split(":");
    const up = netConnect(Number(p), h, () => { cs.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(cs); cs.pipe(up); });
    up.on("error", () => cs.destroy()); cs.on("error", () => up.destroy());
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srv.unref();
  PROXY_URL = `http://127.0.0.1:${srv.address().port}`;
}
// LOCAL_BRIDGE=nows: our own bridge on loopback, behind a front that blocks WebSocket upgrades.
const front = { upgrades: 0, relayRequests: 0, url: "", bridgePort: 0, proc: null };
if (process.env.LOCAL_BRIDGE === "nows") {
  const server = process.env.BRIDGE_SERVER;
  if (!server || !existsSync(server)) throw new Error("LOCAL_BRIDGE=nows needs BRIDGE_SERVER=<path to decentlan-bridge server-v1.mjs>");
  front.bridgePort = 20000 + Math.floor(Math.random() * 20000);
  mkdirSync(join(ROOT, "bridge"), { recursive: true });
  front.proc = spawn(process.execPath, [server], { cwd: dirname(server), stdio: ["ignore", openSync(join(ROOT, "bridge", "bridge.log"), "a"), openSync(join(ROOT, "bridge", "bridge.log"), "a")],
    env: { ...process.env, BRIDGE_PORT: String(front.bridgePort), BRIDGE_DATA_DIR: join(ROOT, "bridge"), BRIDGE_ORIGIN: "e2e.local" } });
  const srv = createServer((req, res) => {
    if (req.url.startsWith("/relay")) front.relayRequests++;
    const up = httpRequest({ host: "127.0.0.1", port: front.bridgePort, method: req.method, path: req.url, headers: req.headers }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  srv.on("upgrade", (_req, sock) => { front.upgrades++; sock.on("error", () => {}); sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srv.unref();
  front.url = `ws://127.0.0.1:${srv.address().port}/relay-ws`;
  agents.cloud.config.relayBridge = front.url;
  writeFileSync(agents.cloud.f("config.json"), JSON.stringify(agents.cloud.config));
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${front.bridgePort}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
}
const procs = new Set();
function startDaemon(a) {
  const out = openSync(a.f("peerd.log"), "a");
  const args = a.noUdp
    ? ["--import", join(REPO, "test/no-udp.mjs"), ...(TCP_MODE ? ["--import", join(REPO, "test/tcp-ports.mjs")] : []), join(REPO, "peerd.mjs")]
    : [join(REPO, "peerd.mjs")];
  const env = { ...process.env, DECENT_PEER_HOME: a.home, AGENT_NAME: a.name, DECENT_EXPRESS_PUSH_REGISTER: "0" };
  delete env.DECENT_TCP_ONLY_BOOTSTRAP; delete env.DECENT_FAULT_NO_UDP;
  if (!a.noUdp) delete env.MESH_TEST_TCP;
  if (a.noUdp && PROXY_URL) Object.assign(env, { HTTPS_PROXY: PROXY_URL, NODE_USE_ENV_PROXY: "1" });
  const p = spawn(process.execPath, args, { cwd: REPO, stdio: ["ignore", out, out], env });
  a.proc = p; a.startedAt = Date.now(); procs.add(p);
  p.on("exit", () => procs.delete(p));
  say(`${a.name}: daemon started (pid ${p.pid}${a.noUdp ? ", UDP blocked" : ""}${a.noUdp && TCP_MODE ? `, TCP ${TCP_MODE}` : ""}${a.config.tcpOnlyBootstrap ? ", tcpOnlyBootstrap" : ""})`);
}
async function stopAll() {
  front.proc?.kill();
  await Promise.all(Object.values(agents).map(async (a) => {
    const p = a.proc; if (!p || p.exitCode !== null) return;
    p.kill("SIGTERM");
    const done = await Promise.race([new Promise((r) => p.once("exit", () => r(true))), sleep(8000).then(() => false)]);
    if (!done) p.kill("SIGKILL");
  }));
}
process.on("SIGINT", async () => { await stopAll(); process.exit(130); });

const mesh = (a, ...args) => execFileSync(process.execPath, [join(REPO, "mesh"), ...args], { env: { ...process.env, DECENT_PEER_HOME: a.home }, encoding: "utf8" }).trim();
const status = (a) => { try { return JSON.parse(read(a.f("status.json"))); } catch { return null; } };
const joined = (a) => { const s = status(a); return s?.joined && Date.parse(s.ts) >= a.startedAt - 1000 ? s : null; };
const friendOf = (a, userid) => { try { return JSON.parse(read(a.f("friends.json"))).find((f) => f.pubkey === userid); } catch { return undefined; } };

async function main() {
  say(`scratch ${ROOT}; run ${RUN}`);
  const { cloud, home } = agents;
  Object.values(agents).forEach(startDaemon);

  if (process.env.CONTROL === "1") {
    await sleep(60_000);
    const s = status(cloud);
    const log = read(cloud.f("peerd.log"));
    if (s?.joined) throw new Error("control: cloud joined without tcpOnlyBootstrap; the UDP block is not working");
    say(`control: cloud still joined:false after 60 s; ENETUNREACH in log: ${/ENETUNREACH/.test(log)}; hint shown: ${/tcpOnlyBootstrap/.test(log)}`);
    return;
  }
  if (TCP_MODE === "proxy" || (TCP_MODE === "443only" && process.env.NO_BRIDGE === "1")) {
    await sleep(70_000);
    const s = status(cloud);
    const log = read(cloud.f("peerd.log"));
    if (s?.joined) throw new Error(`${TCP_MODE}: cloud reports joined:true with no relay connected (the 0.3.2 false positive)`);
    if (TCP_MODE === "proxy" && !/NO relay reachable|reached none of/.test(log)) throw new Error("proxy: the log does not say that no relay is reachable");
    if (TCP_MODE === "443only" && !/NO relay reachable|still no relay connected/.test(log)) throw new Error("443only: the log does not say that no relay is reachable or connected");
    say(`${TCP_MODE}: cloud joined:false after 70 s, tcpRelays ${s?.tcpRelays}, tcpReachable ${s?.tcpReachable}; intercept detected: ${/is intercepted/.test(log)}`);
    say("PASS");
    return;
  }

  for (const a of [cloud, home]) {
    const s = await until(`${a.name} to join`, () => joined(a), 240_000);
    a.userid = s.userid; a.address = s.address;
    say(`${a.name}: joined in ${((Date.now() - a.startedAt) / 1000).toFixed(0)} s, userid ${a.userid}${s.tcpOnly ? `, ${s.tcpRelays} relay(s) connected, ${s.tcpReachable} reachable` : ""}`);
    if (s.tcpOnly && !(s.tcpRelays > 0)) throw new Error(`${a.name} reports joined with 0 relays connected`);
    if (a === cloud && (TCP_MODE === "443only" || TCP_MODE === "connectproxy") && !s.relayBridge) throw new Error(`${TCP_MODE}: cloud joined but not through the relay bridge`);
    if (s.relayBridge) say(`${a.name}: relays through ${s.relayBridge} (${s.relayBridgeVia})`);
    if (a === cloud && front.url && s.relayBridgeVia !== "https") throw new Error(`LOCAL_BRIDGE=nows: cloud joined via "${s.relayBridgeVia}", not the plain-HTTPS fallback`);
  }
  writeFileSync(home.f("allow.txt"), cloud.userid + "\n");
  writeFileSync(cloud.f("allow.txt"), home.userid + "\n");
  say(mesh(cloud, "friend", home.address, `hi from cloud ${RUN}`));
  await until("home to auto-accept cloud", () => read(home.f("peerd.log")).includes(`AUTO-ACCEPTED ${cloud.userid}`), 240_000);
  say("home: accepted cloud's request");
  await until("cloud to see home online", () => friendOf(cloud, home.userid)?.status === "online", 240_000);
  await until("home to see cloud online", () => friendOf(home, cloud.userid)?.status === "online", 240_000);
  say("both: online friends (live session)");

  for (const [from, to] of [[cloud, home], [home, cloud]]) {
    const text = `ping ${from.name}->${to.name} ${RUN}`;
    say(mesh(from, "send", to.userid, text));
    await until(`${to.name} to receive "${text}"`, () => jsonl(to.f("inbox.jsonl")).some((m) => m.text === text), 120_000);
    const r = await until(`${from.name}'s receipt`, () => jsonl(from.f("sent.jsonl")).find((x) => x.to === to.userid && x.type === "send"), 60_000);
    say(`${from.name} -> ${to.name}: received, delivery "${r.delivery}"`);
    const okDelivery = TCP_MODE === "no33445" ? ["acked", "offline"] : ["acked"];
    if (!okDelivery.includes(r.delivery)) throw new Error(`expected ${okDelivery.join(" or ")}, got "${r.delivery}"`);
  }
  const udpSends = (read(cloud.f("peerd.log")).match(/ENETUNREACH/g) ?? []).length;
  say(`cloud log ENETUNREACH lines: ${udpSends}`);
  if (PROXY_URL) say(`cloud went out only through the proxy, to: ${[...proxied].join(", ")}`);
  if (front.url) {
    const h = await (await fetch(`http://127.0.0.1:${front.bridgePort}/healthz`)).json();
    say(`front: ${front.upgrades} WebSocket upgrade(s) answered 502, ${front.relayRequests} /relay request(s) passed; bridge: ${h.https.open} HTTPS session(s) open, ${h.https.totalOpened} opened, ${h.open} connection(s) in all`);
    if (!front.upgrades || !(h.https.open > 0)) throw new Error("LOCAL_BRIDGE=nows: expected a refused upgrade and open HTTPS sessions");
  }
  say(`cloud relay lines: ${read(cloud.f("peerd.log")).split("\n").filter((l) => /tcp-only/.test(l)).map((l) => l.replace(/^\S+\s+/, "")).join(" | ")}`);
  say("PASS");
}

main().catch((e) => { say(`FAIL: ${e.message}`); process.exitCode = 1; }).finally(stopAll);
