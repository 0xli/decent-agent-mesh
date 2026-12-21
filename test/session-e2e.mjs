#!/usr/bin/env node
// Live check of `mesh start --via` (session-client.mjs) through the HTTPS session
// API (sessions.mjs in a mesh host) on the public network.
//
//   node test/session-e2e.mjs [scratch-dir]
//
// "bridge" is a mesh host on this Mac with MESH_SESSIONS (the session API) and a
// scratch folder in the scratch dir (macOS has no tmpfs; MESH_SESSION_SCRATCH_DISK=1).
// "gemini" has only a peer.save and `mesh start --via http://127.0.0.1:<port>`; its
// session client runs with UDP failing and every TCP connection except loopback
// refused, so all it has is HTTP to the bridge. "home" is a normal agent.
// Expected: gemini befriends home, a message each way arrives, `mesh stop` writes
// peer.save.mesh.json with home as a friend (peer.save byte for byte), nothing of gemini's key
// is left on the bridge side, and a second session from the returned file still
// has the friend and can send. Then gemini's client is paused while home sends
// and killed: the bridge holds the session for the unread message, and the next
// `mesh start --via` takes that session over and gets the message. Last, gemini
// stops polling while home sends and nothing restarts it: the bridge keeps the
// session for the unread message (MESH_SESSION_HOLD_MS), then drops it and tells
// gemini's next session that one message was lost.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nacl from "tweetnacl";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "mesh-session-e2e-")));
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
const files = (dir) => { const out = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p); } }; try { walk(dir); } catch {} return out; };

const BR = join(ROOT, "bridge"), SCRATCH = join(ROOT, "bridge-scratch");
const gem = { name: "gemini", home: join(ROOT, "gemini") }, home = { name: "home", home: join(ROOT, "home") };
for (const a of [gem, home]) { mkdirSync(a.home, { recursive: true, mode: 0o700 }); a.f = (x) => join(a.home, x); }
mkdirSync(BR, { recursive: true });
const kp = nacl.box.keyPair();
const SECRET = Buffer.from(kp.secretKey).toString("hex");
writeFileSync(gem.f("peer.save"), JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: Buffer.from(kp.publicKey).toString("hex"), secretKey: SECRET }));

const procs = [];
const PORT = 20000 + Math.floor(Math.random() * 20000);
const VIA = `http://127.0.0.1:${PORT}`;
// Only loopback for gemini's session client: no UDP, no TCP to anything else.
const GEM_ENV = { ...process.env, DECENT_PEER_HOME: gem.home, AGENT_NAME: "gemini", MESH_TEST_TCP: "loopbackonly",
  NODE_OPTIONS: `--import ${join(REPO, "test/no-udp.mjs")} --import ${join(REPO, "test/tcp-ports.mjs")}` };
const mesh = (a, ...args) => execFileSync(process.execPath, [join(REPO, "mesh"), ...args], { env: a === gem ? GEM_ENV : { ...process.env, DECENT_PEER_HOME: a.home }, encoding: "utf8" }).trim();
const status = (a) => { try { return JSON.parse(read(a.f("status.json"))); } catch { return null; } };
const friendOf = (a, userid) => { try { return JSON.parse(read(a.f("friends.json"))).find((f) => f.pubkey === userid); } catch { return undefined; } };

async function main() {
  say(`scratch ${ROOT}; run ${RUN}`);
  const host = spawn(process.execPath, [join(REPO, "host.mjs")], { cwd: REPO, stdio: ["ignore", openSync(join(BR, "host.out"), "a"), openSync(join(BR, "host.out"), "a")],
    env: { ...process.env, HOME: BR, MESH_HOST_DIR: join(BR, "host"), MESH_SESSIONS: `127.0.0.1:${PORT}`, MESH_SESSION_SCRATCH: SCRATCH, MESH_SESSION_SCRATCH_DISK: "1",
      MESH_SESSION_IDLE_MS: "8000", MESH_SESSION_HOLD_MS: "25000" } });
  procs.push(host);
  const hd = spawn(process.execPath, [join(REPO, "peerd.mjs")], { cwd: REPO, stdio: ["ignore", openSync(home.f("peerd.log"), "a"), openSync(home.f("peerd.log"), "a")],
    env: { ...process.env, DECENT_PEER_HOME: home.home, AGENT_NAME: "home", DECENT_EXPRESS_PUSH_REGISTER: "0" } });
  procs.push(hd);
  await until("the session API", async () => { try { return (await fetch(`${VIA}/session`)).status === 405; } catch { return false; } }, 30_000);

  const ha = await until("home's address", () => { const s = status(home); return s?.address ? s : null; }, 60_000);
  home.userid = ha.userid; home.address = ha.address;
  say(mesh(gem, "start", "--via", VIA));
  const sg = status(gem);
  gem.userid = sg.userid; gem.address = sg.address;
  if (existsSync(gem.f("announce-data-key.json")) || existsSync(gem.f("peer.save.friends.json"))) throw new Error("gemini runs SDK files locally: not a session");
  writeFileSync(home.f("allow.txt"), gem.userid + "\n");
  writeFileSync(gem.f("allow.txt"), home.userid + "\n");
  // As Gemini's steps do: the friend request a few seconds after start, while the
  // session's first poll is still held (the 0.4.2 outbox skipped such a line).
  await sleep(5000);
  const firstPollDone = /QUEUED|outbox started/.test(read(gem.f("peerd.log")));
  say(`5 s after start (first poll ${firstPollDone ? "already answered" : "still held"}): ${mesh(gem, "friend", home.address, `hi from gemini ${RUN}`)}`);
  await until("gemini's outbox to take the friend request", () => /QUEUED line 0 friend/.test(read(gem.f("peerd.log"))), 60_000);
  say("gemini: outbox took the friend request (QUEUED line 0 friend)");
  const sh = await until("home to join", () => { const s = status(home); return s?.joined ? s : null; }, 240_000);
  say(`gemini ${gem.userid} (session); home ${home.userid} (joined: ${sh.joined})`);
  await until("home to accept gemini", () => read(home.f("peerd.log")).includes(`AUTO-ACCEPTED ${gem.userid}`), 240_000);
  say("home: accepted gemini's request");
  const f = await until("gemini to see home as a friend", () => { const x = friendOf(gem, home.userid); return x && x.status !== "requested" ? x : null; }, 240_000);
  say(`gemini: home is a friend (${f.status})`);

  for (const [from, to] of [[home, gem], [gem, home]]) {
    const text = `ping ${from.name}->${to.name} ${RUN}`;
    say(mesh(from, "send", to.userid, text));
    const m = await until(`${to.name} to receive "${text}"`, () => jsonl(to.f("inbox.jsonl")).find((x) => x.text === text), 180_000);
    const r = await until(`${from.name}'s receipt`, () => jsonl(from.f("sent.jsonl")).find((x) => x.to === to.userid && x.type === "send"), 60_000);
    say(`${from.name} -> ${to.name}: received (via ${m.via}), delivery "${r.delivery}"`);
  }
  say(`gemini mesh status: ${mesh(gem, "status", "0").split("\n").slice(0, 3).join(" | ")}`);

  const keyBefore = read(gem.f("peer.save"));
  say(mesh(gem, "stop"));
  if (read(gem.f("peer.save")) !== keyBefore) throw new Error("mesh stop rewrote peer.save");
  if (existsSync(gem.f("peer.save.prev"))) throw new Error("mesh stop moved peer.save aside");
  const back = JSON.parse(read(gem.f("peer.save.mesh.json")));
  if (read(gem.f("peer.save.mesh.json")).includes(SECRET)) throw new Error("the state file holds the secret key");
  const fr = JSON.parse(back.meshState?.friends ?? "[]");
  const list = Array.isArray(fr) ? fr : Object.values(fr.friends ?? fr);
  if (!JSON.stringify(list).includes(home.userid)) throw new Error("peer.save.mesh.json does not list home as a friend");
  say(`gemini: state kept in peer.save.mesh.json (${Object.keys(back.meshState).join(", ")}); home is in its friends; peer.save unchanged`);
  await sleep(500);
  const left = readdirSync(SCRATCH).flatMap((d) => readdirSync(join(SCRATCH, d)).filter((n) => n !== "owner.pid"));
  const withKey = files(BR).concat(files(SCRATCH)).filter((p) => read(p).includes(SECRET));
  say(`bridge side: scratch entries left ${left.length}; files with gemini's secret key ${withKey.length}`);
  if (left.length || withKey.length) throw new Error(`bridge kept something: ${[...left, ...withKey].join(", ")}`);

  // A second session from the returned file: the friend is there, a message goes out.
  say(mesh(gem, "start", "--via", VIA));
  await until("gemini's friend list from the returned file", () => friendOf(gem, home.userid), 30_000);
  const text = `again gemini->home ${RUN}`;
  say(mesh(gem, "send", home.userid, text));
  const m = await until(`home to receive "${text}"`, () => jsonl(home.f("inbox.jsonl")).find((x) => x.text === text), 180_000);
  say(`second session: home received (via ${m.via})`);

  const hostOut = () => read(join(BR, "host.out"));
  // gemini's client crashes (paused, then killed) while home sends: the next start takes over and gets it.
  const pid1 = status(gem).pid;
  process.kill(pid1, "SIGSTOP");
  const keptText = `while crashed ${RUN}`;
  say(`gemini paused; ${mesh(home, "send", gem.userid, keptText)}`);
  await until("the bridge to hold the idle session", () => (hostOut().match(/idle, kept for its 1 unread/g) ?? []).length >= 1, 60_000);
  process.kill(pid1, "SIGKILL");
  say("bridge holds the session for the unread message; gemini's client killed");
  say(mesh(gem, "start", "--via", VIA));
  await until("the new client to take the session over", () => /TOOK OVER the session/.test(read(gem.f("peerd.log"))), 20_000);
  const km = await until(`gemini to get "${keptText}" in the new client`, () => jsonl(gem.f("inbox.jsonl")).find((x) => x.text === keptText), 30_000);
  say(`takeover: the new client got the held message (via ${km.via}); ${read(gem.f("peerd.log")).split("\n").find((l) => l.includes("TOOK OVER")).replace(/^\[[^\]]*\] /, "")}`);

  // gemini stops polling (SIGSTOP) while home sends and nothing restarts it: kept for the message, then dropped and counted.
  const pid = status(gem).pid;
  process.kill(pid, "SIGSTOP");
  const lostText = `while away ${RUN}`;
  say(`gemini paused; ${mesh(home, "send", gem.userid, lostText)}`);
  await until("the bridge to hold the idle session for its unread message", () => (hostOut().match(/idle, kept for its 1 unread/g) ?? []).length >= 2, 60_000);
  say("bridge: idle session kept for its unread message");
  await until("the bridge to drop it after the hold", () => /unread message\(s\)\/request\(s\) lost/.test(hostOut()), 60_000);
  say("bridge: dropped after the hold, 1 unread message counted as lost");
  process.kill(pid, "SIGCONT");
  await until("gemini's client to see the session is gone", () => read(gem.f("peerd.log")).includes("SESSION LOST"), 60_000);
  say(mesh(gem, "start", "--via", VIA));
  await until("the next session to report the loss", () => /LOST while no session was open: 1 message/.test(read(gem.f("peerd.log"))), 20_000);
  say(`next session: ${read(gem.f("peerd.log")).split("\n").find((l) => l.includes("LOST while")).replace(/^\[[^\]]*\] /, "")}`);
  say(mesh(gem, "stop"));
  const polls = (read(gem.f("peerd.log")).match(/poll failed/g) ?? []).length;
  say(`gemini's poll failures over the run: ${polls}`);
  say("PASS");
}

main().catch((e) => { say(`FAIL: ${e.message}`); process.exitCode = 1; }).finally(async () => {
  try { if (status(gem)?.online) execFileSync(process.execPath, [join(REPO, "mesh"), "stop"], { env: GEM_ENV }); } catch {}
  for (const p of procs) { try { p.kill("SIGTERM"); } catch {} }
  await sleep(1500);
});
