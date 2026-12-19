// The HTTPS session API (sessions.mjs + memnode.mjs) in a mesh host, no network:
// lifecycle, the updated peer.save coming back, nothing of the identity on disk,
// the idle drop, duplicate refusal (session and home identity), caps.
// The host runs as a child process with HOME, its folder and the scratch folder
// inside one temp dir; bootstrap and Express point nowhere.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nacl from "tweetnacl";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "mesh-sessions-")));
const HOME = join(ROOT, "home"), HOSTDIR = join(HOME, ".decent-mesh-host"), SCRATCH = join(ROOT, "scratch");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u8) => Buffer.from(u8).toString("hex");
const IDLE_MS = 3000;
let proc, BASE, hostLog = "";

function newKey() {
  const k = nacl.box.keyPair();
  return { publicKey: hex(k.publicKey), secretKey: hex(k.secretKey), blob: JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: hex(k.publicKey), secretKey: hex(k.secretKey) }) };
}
const homeKey = newKey();   // run by the host as a home identity
const open = (blob) => fetch(`${BASE}/session`, { method: "POST", body: blob, headers: { "content-type": "application/json" } });
const files = (dir) => { const out = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p); } }; try { walk(dir); } catch {} return out; };
/** Files under ROOT whose bytes contain `needle` (hex, or its base64). */
const containing = (needle) => {
  const b64 = Buffer.from(needle, "hex").toString("base64");
  return files(ROOT).filter((f) => { const s = readFileSync(f, "latin1"); return s.includes(needle) || s.toLowerCase().includes(needle) || s.includes(b64); });
};

before(async () => {
  mkdirSync(HOSTDIR, { recursive: true });
  // One home identity, so a session for its keypair can be refused.
  const idHome = join(ROOT, "homeid");
  mkdirSync(idHome);
  writeFileSync(join(idHome, "peer.save"), homeKey.blob);
  writeFileSync(join(idHome, "config.json"), JSON.stringify({ bootstrapNodes: [{ host: "127.0.0.1", port: 9, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }], expressNodes: [] }));
  writeFileSync(join(HOSTDIR, "identities.json"), JSON.stringify({ identities: { homeid: { home: idHome } } }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  BASE = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [join(REPO, "host.mjs")], {
    cwd: REPO, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME, MESH_HOST_DIR: HOSTDIR, MESH_SESSIONS: `127.0.0.1:${port}`,
      MESH_SESSION_SCRATCH: SCRATCH, MESH_SESSION_SCRATCH_DISK: "1", MESH_SESSION_IDLE_MS: String(IDLE_MS), MESH_SESSION_MAX_PER_IP: "3",
      MESH_SESSION_NETWORK: JSON.stringify({ bootstrapNodes: [{ host: "127.0.0.1", port: 9, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }], expressNodes: [] }) },
  });
  proc.stdout.on("data", (d) => { hostLog += d; });
  proc.stderr.on("data", (d) => { hostLog += d; });
  for (let i = 0; i < 100; i++) { try { await fetch(`${BASE}/session`); break; } catch {} await sleep(100); }
  // The home identity is running (its key is known to the host) before the tests start.
  for (let i = 0; i < 100 && !/\[homeid\] starting/.test(hostLog); i++) await sleep(100);
});
after(async () => { proc?.kill("SIGTERM"); await sleep(500); rmSync(ROOT, { recursive: true, force: true }); });

test("lifecycle: open, poll, profile, end; the updated peer.save comes back", async () => {
  const k = newKey();
  const r = await open(k.blob);
  assert.equal(r.status, 200, await r.clone().text());
  const o = await r.json();
  assert.match(o.session, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(o.idleMs, IDLE_MS);
  assert.ok(o.userid && o.address);
  assert.match(o.note, /DELETE/);

  const p = await (await fetch(`${BASE}/session/${o.session}?since=0&wait=0`)).json();
  assert.equal(p.ok, true);
  assert.deepEqual(p.friends, []);
  assert.equal(p.status.userid, o.userid);

  const pr = await fetch(`${BASE}/session/${o.session}/profile`, { method: "POST", body: JSON.stringify({ name: "gemini", description: "in a sandbox" }) });
  assert.equal(pr.status, 200);
  const bad = await fetch(`${BASE}/session/${o.session}/send`, { method: "POST", body: JSON.stringify({ to: o.userid, text: "hi" }) });
  assert.equal(bad.status, 422, "not a friend: permanent");
  assert.equal((await bad.json()).retry, false);

  const d = await fetch(`${BASE}/session/${o.session}`, { method: "DELETE" });
  assert.equal(d.status, 200);
  const back = JSON.parse(await d.text());
  assert.equal(back.format, "decent-peer-tox-keypair-v1");
  assert.equal(back.publicKey, k.publicKey);
  assert.equal(back.secretKey, k.secretKey);
  assert.equal(back.meshState.profile.name, "gemini");
  assert.equal(typeof back.meshState.announceKey, "string", "the SDK state rides along");
  assert.equal((await fetch(`${BASE}/session/${o.session}?wait=0`)).status, 404);

  // Open again with the returned file: same identity, profile kept.
  const r2 = await (await open(JSON.stringify(back))).json();
  assert.equal(r2.userid, o.userid);
  assert.equal(r2.profile.name, "gemini");
  assert.equal((await fetch(`${BASE}/session/${r2.session}`, { method: "DELETE" })).status, 200);
});

test("nothing of a session identity on disk: no key anywhere, scratch emptied, log has no key", async () => {
  const k = newKey();
  const o = await (await open(k.blob)).json();
  // While it runs: the scratch folder has SDK state files, none with the secret key.
  assert.equal(readdirSync(SCRATCH).length, 1);
  assert.deepEqual(containing(k.secretKey), [], "secret key in a file during the session");
  assert.ok(!files(SCRATCH).some((f) => f.endsWith("peer.save")), "no peer.save written");
  await fetch(`${BASE}/session/${o.session}`, { method: "DELETE" });
  await sleep(200);
  assert.deepEqual(readdirSync(SCRATCH), [], "scratch folder removed");
  assert.deepEqual(containing(k.secretKey), []);
  assert.deepEqual(containing(k.publicKey), [], "not even the public key (hex) on disk");
  assert.ok(!hostLog.includes(k.secretKey) && !hostLog.includes(k.publicKey));
  // The host folder holds only its own files: no session identity in identities.json or host.json.
  assert.deepEqual(readdirSync(HOSTDIR).filter((f) => !/^(host\.(pid|json|log)|identities\.json)$/.test(f)), []);
  assert.ok(!readFileSync(join(HOSTDIR, "host.json"), "utf8").includes(o.userid));
});

test("idle drop: no request for idleMs ends the session and its state", async () => {
  const k = newKey();
  const o = await (await open(k.blob)).json();
  await sleep(IDLE_MS + 2500);
  assert.equal((await fetch(`${BASE}/session/${o.session}?wait=0`)).status, 404);
  assert.deepEqual(readdirSync(SCRATCH), []);
  assert.match(hostLog, /ended \(no request for 3 s\); its updated state is lost/);
  // The identity can open a new session afterwards.
  const again = await open(k.blob);
  assert.equal(again.status, 200);
  await fetch(`${BASE}/session/${(await again.json()).session}`, { method: "DELETE" });
});

test("a held poll keeps the session alive and returns at once when it ends", async () => {
  const k = newKey();
  const o = await (await open(k.blob)).json();
  const t0 = Date.now();
  const held = fetch(`${BASE}/session/${o.session}?since=0`);   // held up to pollMs (20 s)
  await sleep(IDLE_MS + 1500);
  assert.equal((await fetch(`${BASE}/session/${o.session}?wait=0`)).status, 200, "still there: the held poll counts");
  await fetch(`${BASE}/session/${o.session}`, { method: "DELETE" });
  const r = await held;
  assert.ok(Date.now() - t0 < 15_000, "the held poll ended with the session");
  assert.ok([200, 404].includes(r.status));
});

test("duplicates refused: a second session, and a keypair a home identity runs", async () => {
  const k = newKey();
  const a = await (await open(k.blob)).json();
  const dup = await open(k.blob);
  assert.equal(dup.status, 409);
  assert.match((await dup.json()).error, /already hosted/);
  await fetch(`${BASE}/session/${a.session}`, { method: "DELETE" });
  const ok = await open(k.blob);
  assert.equal(ok.status, 200);
  await fetch(`${BASE}/session/${(await ok.json()).session}`, { method: "DELETE" });

  const h = await open(homeKey.blob);
  assert.equal(h.status, 409, "the host runs this keypair from a home folder");
});

test("caps and bad input", async () => {
  const opened = [];
  for (let i = 0; i < 3; i++) { const r = await open(newKey().blob); assert.equal(r.status, 200); opened.push((await r.json()).session); }
  const over = await open(newKey().blob);
  assert.equal(over.status, 429, "per-address cap");
  for (const s of opened) await fetch(`${BASE}/session/${s}`, { method: "DELETE" });

  assert.equal((await open("not json")).status, 400);
  assert.equal((await open(JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: "00", secretKey: "11" }))).status, 400);
  const e = await (await open("{}")).json();
  assert.ok(!/[0-9a-f]{64}/.test(e.error));
  assert.equal((await fetch(`${BASE}/session/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA?wait=0`)).status, 404);
  assert.equal((await fetch(`${BASE}/session`)).status, 405);
});
