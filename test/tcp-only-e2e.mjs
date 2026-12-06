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
// Fresh identities in the scratch dir only; every daemon it starts is stopped.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "mesh-tcponly-")));
const RUN = Date.now().toString(36);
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
  cloud: { name: "cloud", noUdp: true, config: { tcpOnlyBootstrap: process.env.CONTROL !== "1" } },
  home: { name: "home", noUdp: false, config: {} },
};
for (const a of Object.values(agents)) {
  a.home = join(ROOT, a.name);
  mkdirSync(a.home, { recursive: true, mode: 0o700 });
  if (a.home === join(process.env.HOME ?? "", ".decent-peer")) throw new Error("refusing to use ~/.decent-peer");
  a.f = (x) => join(a.home, x);
  writeFileSync(a.f("config.json"), JSON.stringify(a.config));
}
const procs = new Set();
function startDaemon(a) {
  const out = openSync(a.f("peerd.log"), "a");
  const args = a.noUdp ? ["--import", join(REPO, "test/no-udp.mjs"), join(REPO, "peerd.mjs")] : [join(REPO, "peerd.mjs")];
  const env = { ...process.env, DECENT_PEER_HOME: a.home, AGENT_NAME: a.name, DECENT_EXPRESS_PUSH_REGISTER: "0" };
  delete env.DECENT_TCP_ONLY_BOOTSTRAP; delete env.DECENT_FAULT_NO_UDP;
  const p = spawn(process.execPath, args, { cwd: REPO, stdio: ["ignore", out, out], env });
  a.proc = p; a.startedAt = Date.now(); procs.add(p);
  p.on("exit", () => procs.delete(p));
  say(`${a.name}: daemon started (pid ${p.pid}${a.noUdp ? ", UDP blocked" : ""}${a.config.tcpOnlyBootstrap ? ", tcpOnlyBootstrap" : ""})`);
}
async function stopAll() {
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

  for (const a of [cloud, home]) {
    const s = await until(`${a.name} to join`, () => joined(a), 240_000);
    a.userid = s.userid; a.address = s.address;
    say(`${a.name}: joined in ${((Date.now() - a.startedAt) / 1000).toFixed(0)} s, userid ${a.userid}`);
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
    if (r.delivery !== "acked") throw new Error(`expected a live ACK, got "${r.delivery}"`);
  }
  const udpSends = (read(cloud.f("peerd.log")).match(/ENETUNREACH/g) ?? []).length;
  say(`cloud log ENETUNREACH lines: ${udpSends}`);
  say("PASS");
}

main().catch((e) => { say(`FAIL: ${e.message}`); process.exitCode = 1; }).finally(stopAll);
