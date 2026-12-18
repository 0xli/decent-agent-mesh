#!/usr/bin/env node
// Live check of a mesh host: several identities in ONE process, on the public network.
//
//   node test/host-e2e.mjs [scratch-dir]      (npm run test:host)
//
// One host runs alpha, beta and gamma (fresh throwaway identities in the scratch
// dir) plus "broken", which cannot start (its key file is a folder). Checks:
//   - broken fails alone; the other three join (one identity's error stops no other),
//   - gamma throws an uncaught error once after it joins (DECENT_FAULT_HOST_THROW):
//     gamma alone restarts, same userid, alpha and beta are not touched,
//   - friend-first per identity: beta (no allow.txt) only logs alpha's request until
//     `mesh --id beta accept`; gamma auto-accepts alpha from its own allow.txt,
//   - messages both ways alpha<->beta and alpha<->gamma,
//   - `mesh --id beta stop` stops beta only (same host pid, alpha and gamma keep their
//     heartbeat and still talk); a text to beta while it is down goes to Express and
//     arrives after `mesh --id beta start`,
//   - DECENT_PEER_HOME=<beta's home> mesh stop|start goes through the host too,
//   - a one-identity peerd refuses a hosted home (exit 3),
//   - `mesh host list --json` names every identity and its state.
// Never touches ~/.decent-peer*; stops the host it starts.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "mesh-host-")));
if (ROOT.startsWith(join(process.env.HOME ?? "/nonexistent", ".decent-peer"))) throw new Error("refusing to use ~/.decent-peer*");
mkdirSync(ROOT, { recursive: true });
const HOST = join(ROOT, "host");
const RUN = Date.now().toString(36);
const t0 = Date.now();
const T = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const say = (m) => console.log(`[${T()}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const jsonl = (f) => read(f).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
async function until(what, cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await cond(); if (v) return v; await sleep(500); }
  throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
}
const ENV = { ...process.env, MESH_HOST_DIR: HOST, DECENT_EXPRESS_PUSH_REGISTER: "0", DECENT_FAULT_HOST_THROW: "gamma" };
delete ENV.DECENT_PEER_HOME; delete ENV.MESH_ID;
const mesh = (...args) => execFileSync(process.execPath, [join(REPO, "mesh"), ...args], { env: ENV, encoding: "utf8" }).trim();
const meshAt = (home, ...args) => spawnSync(process.execPath, [join(REPO, "mesh"), ...args], { env: { ...ENV, DECENT_PEER_HOME: home }, encoding: "utf8" });
const hostPid = () => Number(read(join(HOST, "host.pid"))) || 0;
const hostList = () => JSON.parse(mesh("host", "list", "--json"));

const ids = {};
for (const name of ["alpha", "beta", "gamma", "broken"]) {
  const home = join(ROOT, name);
  ids[name] = { name, home, f: (x) => join(home, x) };
}
const status = (a) => { try { return JSON.parse(read(a.f("status.json"))); } catch { return null; } };
const inbox = (a) => jsonl(a.f("inbox.jsonl"));
const got = (a, text) => inbox(a).find((m) => m.text === text);
const friendOf = (a, userid) => { try { return JSON.parse(read(a.f("friends.json"))).find((f) => f.pubkey === userid); } catch { return undefined; } };
const checks = [];
const check = (name, ok) => { checks.push([name, !!ok]); say(`${ok ? "PASS" : "FAIL"}  ${name}`); };

async function main() {
  say(`scratch ${ROOT}; repo ${REPO}; run ${RUN}`);
  const { alpha, beta, gamma, broken } = ids;
  for (const a of Object.values(ids)) say(mesh("host", "add", a.name, "--home", a.home).split("\n")[0]);
  // An identity that cannot start: its key file is a folder (Peer.create throws EISDIR).
  // (A key file that is not JSON does not do: the peer replaces it with a new key.)
  mkdirSync(broken.f("peer.save"), { recursive: true });
  writeFileSync(gamma.f("allow.txt"), ""); // filled with alpha's userid once known
  say(mesh("host", "start").split("\n")[0]);
  const pid0 = hostPid();
  check("host is running", pid0 > 0);

  for (const a of [alpha, beta, gamma]) {
    const s = await until(`${a.name} to join`, () => { const s = status(a); return s?.joined && s.online ? s : null; }, 240_000);
    a.userid = s.userid; a.address = s.address;
    say(`${a.name}: joined, userid ${a.userid}`);
  }
  check("three identities joined in one process", [alpha, beta, gamma].every((a) => status(a)?.host?.pid === pid0) && new Set([alpha, beta, gamma].map((a) => a.userid)).size === 3);
  const lb = hostList().identities.find((r) => r.name === "broken");
  check(`the broken identity failed alone (${lb.state}: ${lb.error ?? ""})`, lb.state === "failed" && hostPid() === pid0);

  // gamma's injected crash: 1 s after its first join. It restarts alone.
  await until("gamma's crash and restart", () => read(gamma.f("peerd.log")).includes("CRASH (this identity only"), 30_000);
  say("gamma: crashed (fault injection), restarting");
  const back = await until("gamma to join again", () => { const r = hostList().identities.find((x) => x.name === "gamma"); return r.state === "running" && r.restarts >= 1 ? r : null; }, 240_000);
  check("gamma restarted alone, same userid, host pid unchanged", back.userid === gamma.userid && hostPid() === pid0);
  check("alpha and beta were not restarted", hostList().identities.filter((r) => ["alpha", "beta"].includes(r.name)).every((r) => r.restarts === 0 && r.state === "running"));

  // Friend-first, per identity: gamma auto-accepts alpha (its allow.txt); beta does not (it has none).
  writeFileSync(gamma.f("allow.txt"), alpha.userid + "\n");
  say(mesh("--id", "alpha", "friend", beta.address, `hi beta ${RUN}`));
  say(mesh("--id", "alpha", "friend", gamma.address, `hi gamma ${RUN}`));
  await until("gamma to auto-accept alpha", () => read(gamma.f("peerd.log")).includes(`AUTO-ACCEPTED ${alpha.userid}`), 240_000);
  say("gamma: auto-accepted alpha (allow.txt)");
  const req = await until("beta to log alpha's request", () => jsonl(beta.f("requests.jsonl")).find((r) => r.from === alpha.userid), 240_000);
  await sleep(3000);
  check(`beta logged the request ("${req.hello}") and did not auto-accept (no allow.txt)`, !read(beta.f("peerd.log")).includes("AUTO-ACCEPTED") && friendOf(beta, alpha.userid) === undefined);
  say(mesh("--id", "beta", "accept", alpha.userid));
  for (const a of [beta, gamma]) {
    await until(`alpha to see ${a.name} online`, () => friendOf(alpha, a.userid)?.status === "online", 240_000);
    say(`alpha: ${a.name} is an online friend`);
  }

  const texts = {
    ab: `alpha to beta ${RUN}`, ba: `beta to alpha ${RUN}`, ag: `alpha to gamma ${RUN}`, ga: `gamma to alpha ${RUN}`,
  };
  mesh("--id", "alpha", "send", beta.userid, texts.ab);
  mesh("--id", "alpha", "send", gamma.userid, texts.ag);
  await until("beta and gamma to see alpha online", () => friendOf(beta, alpha.userid)?.status === "online" && friendOf(gamma, alpha.userid)?.status === "online", 120_000);
  mesh("--id", "beta", "send", alpha.userid, texts.ba);
  mesh("--id", "gamma", "send", alpha.userid, texts.ga);
  for (const [to, t] of [[beta, texts.ab], [gamma, texts.ag], [alpha, texts.ba], [alpha, texts.ga]]) {
    const m = await until(`${to.name} to receive "${t}"`, () => got(to, t), 120_000);
    say(`${to.name}: got "${t}" (${m.via})`);
  }
  check("alpha<->beta and alpha<->gamma messages arrived both ways", true);
  check("mesh --id beta inbox reads beta's inbox", meshAt(ROOT, "--id", "beta", "peek", "--json").stdout.includes(texts.ab));

  // Stop beta only.
  say(mesh("--id", "beta", "stop"));
  check("beta stopped: offline in status.json, no host lock", status(beta)?.online === false && !existsSync(beta.f("peerd.host")));
  check("host still running (same pid)", hostPid() === pid0);
  const ts0 = { alpha: status(alpha).ts, gamma: status(gamma).ts };
  const AG2 = `alpha to gamma after beta stopped ${RUN}`, AB2 = `alpha to beta while it is stopped ${RUN}`;
  mesh("--id", "alpha", "send", gamma.userid, AG2);
  await until(`gamma to receive "${AG2}"`, () => got(gamma, AG2), 120_000);
  say("gamma: still receives while beta is stopped");
  await until("alpha to see beta offline", () => friendOf(alpha, beta.userid)?.status !== "online", 120_000);
  mesh("--id", "alpha", "send", beta.userid, AB2);
  await until("alpha's and gamma's heartbeat to move on", () => status(alpha).ts !== ts0.alpha && status(gamma).ts !== ts0.gamma, 40_000);
  check("alpha and gamma keep running while beta is stopped", status(alpha).online && status(gamma).online && hostList().identities.filter((r) => r.name !== "broken" && r.name !== "beta").every((r) => r.state === "running"));
  check("host list shows beta stopped", hostList().identities.find((r) => r.name === "beta").state === "stopped");

  // A one-identity peerd refuses a hosted home.
  const solo = spawnSync(process.execPath, [join(REPO, "peerd.mjs")], { env: { ...ENV, DECENT_PEER_HOME: alpha.home }, encoding: "utf8", timeout: 20_000 });
  check(`peerd refuses a hosted home (exit ${solo.status}: ${solo.stderr.trim().split("\n")[0]})`, solo.status === 3);

  // Start beta again (through DECENT_PEER_HOME, routed to the host); the Express copy arrives.
  const st = meshAt(beta.home, "start");
  say(st.stdout.trim().split("\n")[0]);
  check("DECENT_PEER_HOME=<beta> mesh start goes through the host", st.status === 0 && /hosted identity "beta"/.test(st.stdout));
  const m = await until(`beta to receive "${AB2}" after its restart`, () => got(beta, AB2), 240_000);
  check(`beta got the text sent while it was stopped (${m.via})`, m.text === AB2);
  const s2 = meshAt(beta.home, "status");
  check("mesh status shows beta hosted", /hosted as "beta"/.test(s2.stdout));
  const sp = meshAt(beta.home, "stop");
  check("DECENT_PEER_HOME=<beta> mesh stop stops beta only", sp.status === 0 && hostPid() === pid0 && status(alpha).online && !existsSync(beta.f("peerd.host")));

  console.log("\n" + mesh("host", "list"));
  return checks.every(([, ok]) => ok);
}

let ok = false;
try { ok = await main(); }
catch (e) { say(`ERROR ${e.message}`); }
finally {
  try { say(mesh("host", "stop")); } catch (e) { say(`host stop: ${e.message}`); }
  check("after host stop, no identity is left running", Object.values(ids).every((a) => !existsSync(a.f("peerd.host"))) && !hostPid());
  ok = ok && checks.every(([, c]) => c);
}
say(`logs and state: ${ROOT} (host.log in ${HOST})`);
console.log(ok ? "\nHOST E2E PASSED" : "\nHOST E2E FAILED");
process.exit(ok ? 0 : 1);
