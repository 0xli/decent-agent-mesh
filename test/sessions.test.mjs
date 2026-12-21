// The HTTPS session API (sessions.mjs + memnode.mjs) in a mesh host, no network:
// lifecycle (the updated state comes back, never the key), nothing of the
// identity on disk, the idle drop, duplicate refusal, the key check, the session
// id only in a header, abuse limits (opens in progress, body size before read,
// open rate), an orphaned open, and the client side: --via must be https, and
// mesh stop writes nothing that is not this identity's.
// The host runs as a child process with HOME, its folder and the scratch folder
// inside one temp dir; bootstrap and Express point nowhere. Each test sends its
// own X-Real-IP, so the per-address limits of one test do not touch another.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer, request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nacl from "tweetnacl";
import { addressKey } from "../sessions.mjs";
import { parseBlob } from "../memnode.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "mesh-sessions-")));
const HOME = join(ROOT, "home"), HOSTDIR = join(HOME, ".decent-mesh-host"), SCRATCH = join(ROOT, "scratch");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u8) => Buffer.from(u8).toString("hex");
const IDLE_MS = 3000;
const NOWHERE = JSON.stringify({ bootstrapNodes: [{ host: "127.0.0.1", port: 9, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }], expressNodes: [] });
let proc, BASE, PORT, hostLog = "";
let ipN = 0;
const newIp = () => `198.51.100.${++ipN}`;

function newKey() {
  const k = nacl.box.keyPair();
  return { publicKey: hex(k.publicKey), secretKey: hex(k.secretKey), blob: JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: hex(k.publicKey), secretKey: hex(k.secretKey) }) };
}
const homeKey = newKey();   // run by the host as a home identity
const open = (blob, ip, base = BASE, signal) => fetch(`${base}/session`, { method: "POST", body: blob, headers: { "content-type": "application/json", "x-real-ip": ip }, signal });
const call = (id, method, path = "", body) => fetch(`${BASE}/session${path}`, { method, headers: { authorization: `Session ${id}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
const end = (id) => call(id, "DELETE");
const files = (dir) => { const out = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p); } }; try { walk(dir); } catch {} return out; };
/** The host's private scratch folder, and the session folders in it. */
const privateDir = () => readdirSync(SCRATCH).filter((n) => n.startsWith("mesh-sessions-")).map((n) => join(SCRATCH, n));
const sessionDirs = () => privateDir().flatMap((d) => readdirSync(d).filter((n) => n !== "owner.pid"));
/** Files under ROOT whose bytes contain `needle` (hex, or its base64). */
const containing = (needle) => {
  const b64 = Buffer.from(needle, "hex").toString("base64");
  return files(ROOT).filter((f) => { const s = readFileSync(f, "latin1"); return s.includes(needle) || s.toLowerCase().includes(needle) || s.includes(b64); });
};
/** A POST /session that sends its headers and then nothing: an open in progress. */
function hangingOpen(ip, length) {
  return new Promise((resolve) => {
    const req = request(`${BASE}/session`, { method: "POST", headers: { "content-type": "application/json", "content-length": length, "x-real-ip": ip } });
    req.on("error", () => {});
    req.on("response", (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve({ req, status: res.statusCode, body: b, connection: res.headers.connection })); });
    req.flushHeaders();
    setTimeout(() => resolve({ req, status: null }), 800);
  });
}
function startHost(port, extraEnv = {}, logTo = (d) => { hostLog += d; }) {
  const p = spawn(process.execPath, [join(REPO, "host.mjs")], {
    cwd: REPO, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME, MESH_HOST_DIR: HOSTDIR, MESH_SESSIONS: `127.0.0.1:${port}`,
      MESH_SESSION_SCRATCH: SCRATCH, MESH_SESSION_SCRATCH_DISK: "1", MESH_SESSION_IDLE_MS: String(IDLE_MS), MESH_SESSION_MAX_PER_IP: "3",
      MESH_SESSION_NETWORK: NOWHERE, ...extraEnv },
  });
  p.stdout.on("data", logTo); p.stderr.on("data", logTo);
  return p;
}
async function waitUp(base) { for (let i = 0; i < 100; i++) { try { await fetch(`${base}/session`); return; } catch {} await sleep(100); } throw new Error("host did not come up"); }

before(async () => {
  mkdirSync(HOSTDIR, { recursive: true });
  // One home identity, so a session for its keypair can be refused.
  const idHome = join(ROOT, "homeid");
  mkdirSync(idHome);
  writeFileSync(join(idHome, "peer.save"), homeKey.blob);
  writeFileSync(join(idHome, "config.json"), NOWHERE);
  writeFileSync(join(HOSTDIR, "identities.json"), JSON.stringify({ identities: { homeid: { home: idHome } } }));
  PORT = 20000 + Math.floor(Math.random() * 20000);
  BASE = `http://127.0.0.1:${PORT}`;
  proc = startHost(PORT);
  await waitUp(BASE);
  // The home identity is running (its key is known to the host) before the tests start.
  for (let i = 0; i < 100 && !/\[homeid\] starting/.test(hostLog); i++) await sleep(100);
});
after(async () => { proc?.kill("SIGTERM"); await sleep(500); rmSync(ROOT, { recursive: true, force: true }); });

test("lifecycle: open, poll, profile, end; the updated state comes back without the key", async () => {
  const k = newKey(), ip = newIp();
  const r = await open(k.blob, ip);
  assert.equal(r.status, 200, await r.clone().text());
  const o = await r.json();
  assert.match(o.session, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(o.idleMs, IDLE_MS);
  assert.ok(o.userid && o.address);
  assert.match(o.note, /Authorization: Session/);

  const p = await (await call(o.session, "GET", "?since=0&wait=0")).json();
  assert.equal(p.ok, true);
  assert.deepEqual(p.friends, []);
  assert.equal(p.status.userid, o.userid);

  assert.equal((await call(o.session, "POST", "/profile", { name: "gemini", description: "in a sandbox" })).status, 200);
  const bad = await call(o.session, "POST", "/send", { to: o.userid, text: "hi" });
  assert.equal(bad.status, 422, "not a friend: permanent");
  assert.equal((await bad.json()).retry, false);

  const d = await end(o.session);
  assert.equal(d.status, 200);
  const text = await d.text();
  assert.ok(!text.includes(k.secretKey), "DELETE must not return the secret key");
  const back = JSON.parse(text);
  assert.equal(back.publicKey, k.publicKey);
  assert.equal(back.secretKey, undefined);
  assert.equal(back.meshState.v, 1);
  assert.equal(back.meshState.profile.name, "gemini");
  assert.equal(typeof back.meshState.announceKey, "string", "the SDK state rides along");
  assert.equal((await call(o.session, "GET", "?wait=0")).status, 404);

  // The client merges meshState into its own peer.save and opens again: same identity, profile kept.
  const merged = JSON.stringify({ ...JSON.parse(k.blob), meshState: back.meshState });
  const r2 = await (await open(merged, ip)).json();
  assert.equal(r2.userid, o.userid);
  assert.equal(r2.profile.name, "gemini");
  assert.equal((await end(r2.session)).status, 200);
});

test("the session id only in a header: not in any URL", async () => {
  const k = newKey();
  const o = await (await open(k.blob, newIp())).json();
  const inPath = await fetch(`${BASE}/session/${o.session}?wait=0`);
  assert.equal(inPath.status, 404);
  assert.match((await inPath.json()).error, /Authorization: Session/);
  assert.equal((await fetch(`${BASE}/session/send`, { method: "POST", body: "{}" })).status, 401, "an action without the header");
  assert.equal((await fetch(`${BASE}/session`, { method: "DELETE" })).status, 401);
  assert.equal((await call("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "GET", "?wait=0")).status, 404);
  assert.equal((await end(o.session)).status, 200);
});

test("the public key must be the secret key's: a squatter cannot hold someone's slot", async () => {
  const victim = newKey(), other = newKey();
  const forged = JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: victim.publicKey, secretKey: other.secretKey });
  assert.throws(() => parseBlob(forged), /not the public key of secretKey/);
  const r = await open(forged, newIp());
  assert.equal(r.status, 400);
  const e = await r.json();
  assert.match(e.error, /not the public key/);
  assert.ok(!e.error.includes(victim.publicKey) && !e.error.includes(other.secretKey));
  // The owner opens; the forged file still gets 400, not 409 (which would also say "hosted").
  const ok = await (await open(victim.blob, newIp())).json();
  assert.equal((await open(forged, newIp())).status, 400);
  assert.equal((await end(ok.session)).status, 200);
});

test("nothing of a session identity on disk: no key anywhere, scratch emptied, log has no key", async () => {
  const k = newKey();
  const o = await (await open(k.blob, newIp())).json();
  // While it runs: one session folder in the private 0700 folder, none of it holding the secret key.
  assert.equal(privateDir().length, 1);
  assert.equal(statSync(privateDir()[0]).mode & 0o777, 0o700);
  assert.equal(sessionDirs().length, 1);
  assert.deepEqual(containing(k.secretKey), [], "secret key in a file during the session");
  assert.ok(!files(SCRATCH).some((f) => f.endsWith("peer.save")), "no peer.save written");
  await end(o.session);
  await sleep(200);
  assert.deepEqual(sessionDirs(), [], "session folder removed");
  assert.deepEqual(containing(k.secretKey), []);
  assert.deepEqual(containing(k.publicKey), [], "not even the public key (hex) on disk");
  assert.ok(!hostLog.includes(k.secretKey) && !hostLog.includes(k.publicKey));
  assert.ok(!hostLog.includes(o.session), "no session id in the log");
  // The host folder holds only its own files: no session identity in identities.json or host.json.
  assert.deepEqual(readdirSync(HOSTDIR).filter((f) => !/^(host\.(pid|json|log)|identities\.json)$/.test(f)), []);
  assert.ok(!readFileSync(join(HOSTDIR, "host.json"), "utf8").includes(o.userid));
});

test("idle drop: no request for idleMs ends the session and its state", async () => {
  const k = newKey(), ip = newIp();
  const o = await (await open(k.blob, ip)).json();
  await sleep(IDLE_MS + 2500);
  const gone = await call(o.session, "GET", "?wait=0");
  assert.equal(gone.status, 404);
  assert.match((await gone.json()).error, /session ended \(no request for \d+ s\)/);
  assert.deepEqual(sessionDirs(), []);
  assert.match(hostLog, /ended \(no request for \d+ s\); its updated state is lost/);
  // The identity can open a new session afterwards.
  const again = await open(k.blob, ip);
  assert.equal(again.status, 200);
  await end((await again.json()).session);
});

test("a held poll keeps the session alive and returns at once when it ends", async () => {
  const k = newKey();
  const o = await (await open(k.blob, newIp())).json();
  const t0 = Date.now();
  const held = call(o.session, "GET", "?since=0");   // held up to pollMs (20 s)
  await sleep(IDLE_MS + 1500);
  assert.equal((await call(o.session, "GET", "?wait=0")).status, 200, "still there: the held poll counts");
  await end(o.session);
  const r = await held;
  assert.ok(Date.now() - t0 < 15_000, "the held poll ended with the session");
  assert.ok([200, 404].includes(r.status));
});

test("a second open by the owner takes the running session over; a home identity's keypair is refused", async () => {
  const k = newKey();
  const a = await (await open(k.blob, newIp())).json();
  const held = call(a.session, "GET", "?since=0");   // the first client's poll, held
  await sleep(200);
  // The client "crashed" and starts again with the same peer.save.
  const r = await open(k.blob, newIp());
  assert.equal(r.status, 200, "no lockout");
  const b = await r.json();
  assert.equal(b.takenOver, true);
  assert.notEqual(b.session, a.session);
  assert.equal(b.userid, a.userid);
  assert.match(b.note, /took that session over/);
  const h = await held;
  assert.equal(h.status, 404, "the old client's held poll ends at once");
  assert.match((await h.json()).error, /taken over/);
  const old = await call(a.session, "GET", "?wait=0");
  assert.equal(old.status, 404);
  assert.match((await old.json()).error, /taken over/);
  assert.equal((await call(b.session, "GET", "?since=0&wait=0")).status, 200);
  assert.equal(sessionDirs().length, 1, "still one running identity");
  assert.equal((await end(a.session)).status, 404, "the old id cannot end it");
  assert.equal((await end(b.session)).status, 200);
  assert.equal((await open(homeKey.blob, newIp())).status, 409, "the host runs this keypair from a home folder");
});

test("a busy identity's delivered-id history: a large peer.save opens, the state comes back trimmed", async () => {
  const k = newKey();
  const nowSec = Math.floor(Date.now() / 1000);
  const ids = Array.from({ length: 20_000 }, (_, i) => [`mxt${i.toString(36).padStart(6, "0")}-${"x".repeat(12)}`, nowSec - 20_000 + i]);
  const delivered = JSON.stringify({ v: 2, ids });
  const blob = JSON.stringify({ ...JSON.parse(k.blob), meshState: { v: 1, delivered } });
  assert.ok(blob.length > 256 << 10 && blob.length < 2 << 20, `blob ${blob.length} B`);
  const r = await open(blob, newIp());
  assert.equal(r.status, 200, await r.clone().text());
  const o = await r.json();
  const back = await (await end(o.session)).json();
  const got = JSON.parse(back.meshState.delivered);
  assert.equal(got.ids.length, 2000);
  assert.deepEqual(got.ids.at(-1), ids.at(-1), "the newest ids are kept");
  assert.deepEqual(got.ids[0], ids[20_000 - 2000]);
  // Merged and opened again: well under the cap from now on.
  const merged = JSON.stringify({ ...JSON.parse(k.blob), meshState: back.meshState });
  assert.ok(merged.length < 256 << 10);
  const again = await open(merged, newIp());
  assert.equal(again.status, 200);
  await end((await again.json()).session);
});

test("limits: opens in progress count, an oversized body is refused before it is read, open rate, per-address cap", async () => {
  // An open whose body has not arrived holds this address's one open-in-progress slot.
  const ip = newIp();
  const hanging = await hangingOpen(ip, 300);
  assert.equal(hanging.status, null, "still waiting for its body");
  const second = await open(newKey().blob, ip);
  assert.equal(second.status, 429);
  assert.match((await second.json()).error, /already in progress/);
  hanging.req.destroy();
  await sleep(300);

  // Content-Length over the limit: answered at once, connection closed, body never read.
  const t0 = Date.now();
  const big = await hangingOpen(newIp(), 3 << 20);
  assert.equal(big.status, 413);
  assert.ok(Date.now() - t0 < 700, "answered without waiting for the body");
  assert.equal(big.connection, "close");
  big.req.destroy();

  // Per address: 3 sessions; IPv6 counted per /64.
  const v6 = ["2001:db8:1:2::a", "2001:db8:1:2:ffff::1", "2001:0db8:0001:0002:0:0:0:9", "2001:db8:1:3::1"];
  assert.equal(addressKey(v6[0]), addressKey(v6[1]));
  assert.equal(addressKey(v6[0]), addressKey(v6[2]));
  assert.notEqual(addressKey(v6[0]), addressKey(v6[3]));
  assert.equal(addressKey("::ffff:198.51.100.7"), "198.51.100.7");
  const opened = [];
  for (const a of v6.slice(0, 3)) { const r = await open(newKey().blob, a); assert.equal(r.status, 200); opened.push((await r.json()).session); }
  const over = await open(newKey().blob, "2001:db8:1:2::77");
  assert.equal(over.status, 429, "same /64: per-address cap");
  const other = await open(newKey().blob, v6[3]);
  assert.equal(other.status, 200, "another /64");
  opened.push((await other.json()).session);
  for (const s of opened) await end(s);

  // X-Forwarded-For is ignored: it cannot dodge the per-address limits.
  const fwdIp = newIp();
  const h2 = await hangingOpen(fwdIp, 300);
  const viaXff = await fetch(`${BASE}/session`, { method: "POST", body: newKey().blob, headers: { "x-real-ip": fwdIp, "x-forwarded-for": "203.0.113.9" } });
  assert.equal(viaXff.status, 429);
  h2.req.destroy();

  // Open rate: 10 per address per minute, bad ones included.
  const rip = newIp();
  for (let i = 0; i < 10; i++) assert.equal((await open("not json", rip)).status, 400);
  const limited = await open(newKey().blob, rip);
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /per minute/);
});

test("all actions share the per-session rate limit", async () => {
  const o = await (await open(newKey().blob, newIp())).json();
  let limited = null;
  for (let i = 0; i < 31 && !limited; i++) {
    const r = await call(o.session, "POST", i % 2 ? "/accept" : "/profile", i % 2 ? { userid: "nobody" } : { name: `n${i}` });
    if (r.status === 429) limited = { i, body: await r.json() };
  }
  assert.ok(limited, "the 31st action is refused");
  assert.equal(limited.i, 30);
  assert.equal(limited.body.retry, true);
  await end(o.session);
});

test("bad input", async () => {
  const ip = newIp();
  assert.equal((await open("not json", ip)).status, 400);
  assert.equal((await open(JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: "00", secretKey: "11" }), ip)).status, 400);
  const e = await (await open("{}", ip)).json();
  assert.ok(!/[0-9a-f]{64}/.test(e.error));
  assert.equal((await fetch(`${BASE}/session`)).status, 405);
});

test("an open the client gave up on is dropped at once, not left holding the identity", async () => {
  const port = PORT + 1;
  let log2 = "";
  const p2 = startHost(port, { MESH_SESSION_TEST_OPEN_DELAY_MS: "1500", MESH_HOST_DIR: join(ROOT, "host2") }, (d) => { log2 += d; });
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitUp(base);
    const k = newKey(), ip = newIp();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    await assert.rejects(open(k.blob, ip, base, ac.signal));
    for (let i = 0; i < 40 && !/left before the open was answered/.test(log2); i++) await sleep(100);
    assert.match(log2, /ended \(the client left before the open was answered\)/);
    const again = await open(k.blob, ip, base);
    assert.equal(again.status, 200, "the identity is free again (no 409)");
  } finally { p2.kill("SIGTERM"); await sleep(300); }
});

test("mesh start --via: https only (plain http just for localhost)", () => {
  const h = join(ROOT, "via-cli");
  mkdirSync(h, { recursive: true });
  writeFileSync(join(h, "peer.save"), newKey().blob);
  const run = (url) => { try { execFileSync(process.execPath, [join(REPO, "mesh"), "start", "--via", url], { env: { ...process.env, DECENT_PEER_HOME: h }, encoding: "utf8", stdio: "pipe" }); return ""; } catch (e) { return String(e.stderr) + String(e.stdout); } };
  for (const bad of ["http://bridge.example.com", "http://10.0.0.5:8790", "ftp://bridge.example.com", "bridge.example.com"]) {
    assert.match(run(bad), /needs an https:\/\/ URL/, bad);
  }
  // Allowed: the check passes (it then fails to reach a closed port, which is a different error).
  for (const okUrl of ["http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"]) {
    assert.doesNotMatch(run(okUrl), /needs an https:\/\/ URL/, okUrl);
  }
});

// The client side of mesh stop, against a fake session server that answers DELETE as told.
async function clientStop(answer, { swapKeyBeforeStop = false } = {}) {
  const k = newKey();
  const h = mkdtempSync(join(ROOT, "client-"));
  writeFileSync(join(h, "peer.save"), k.blob);
  const seen = [];
  const SID = "S".repeat(32);
  const srv = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    req.resume();
    const j = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && req.url === "/session") return j({ ok: true, session: SID, userid: "U", address: "A", friends: [], idleMs: 90000, pollMs: 20000 });
    if (req.method === "GET") return setTimeout(() => j({ ok: true, events: [], next: 0, status: {}, friends: [] }), 300);
    if (req.method === "DELETE") return j(answer(k));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const via = `http://127.0.0.1:${srv.address().port}`;
  const c = spawn(process.execPath, [join(REPO, "session-client.mjs")], { cwd: REPO, env: { ...process.env, DECENT_PEER_HOME: h, MESH_VIA: via }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 50 && !seen.some((x) => x.method === "GET"); i++) await sleep(100);
  const swapped = newKey();
  if (swapKeyBeforeStop) writeFileSync(join(h, "peer.save"), swapped.blob);
  c.kill("SIGTERM");
  await new Promise((r) => c.on("exit", r));
  srv.close();
  return { k, h, seen, out, SID, swapped };
}

test("mesh stop keeps the server's state only for this identity, and never rewrites peer.save", async () => {
  const state = { v: 1, savedAt: "x", profile: { name: "n" }, friends: "{}" };
  // Good answer: the state in peer.save.mesh.json, peer.save byte for byte, nothing moved aside,
  // the id only in the header.
  const good = await clientStop((k) => ({ ok: true, publicKey: k.publicKey, meshState: state }));
  assert.equal(readFileSync(join(good.h, "peer.save"), "utf8"), good.k.blob);
  const kept = JSON.parse(readFileSync(join(good.h, "peer.save.mesh.json"), "utf8"));
  assert.equal(kept.publicKey, good.k.publicKey);
  assert.deepEqual(kept.meshState, state);
  assert.ok(!JSON.stringify(kept).includes(good.k.secretKey));
  assert.equal(statSync(join(good.h, "peer.save.mesh.json")).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(good.h, "peer.save.prev")));
  assert.ok(good.seen.every((x) => !x.url.includes(good.SID)), "no session id in a URL");
  assert.ok(good.seen.filter((x) => x.method !== "POST").every((x) => x.auth === `Session ${good.SID}`));

  // An answer for another identity: nothing written.
  const other = newKey();
  const wrong = await clientStop(() => ({ ok: true, publicKey: other.publicKey, meshState: state }));
  assert.equal(readFileSync(join(wrong.h, "peer.save"), "utf8"), wrong.k.blob);
  assert.ok(!existsSync(join(wrong.h, "peer.save.prev")));
  assert.ok(!existsSync(join(wrong.h, "peer.save.mesh.json")));
  assert.match(wrong.out, /another identity/);

  // A malformed state: nothing written.
  const junk = await clientStop((k) => ({ ok: true, publicKey: k.publicKey, meshState: { v: 2, friends: 5 } }));
  assert.equal(readFileSync(join(junk.h, "peer.save"), "utf8"), junk.k.blob);
  assert.ok(!existsSync(join(junk.h, "peer.save.prev")));
  assert.ok(!existsSync(join(junk.h, "peer.save.mesh.json")));

  // peer.save replaced by another key while the session ran: nothing is written.
  const sw = await clientStop((k) => ({ ok: true, publicKey: k.publicKey, meshState: state }), { swapKeyBeforeStop: true });
  assert.equal(readFileSync(join(sw.h, "peer.save"), "utf8"), sw.swapped.blob);
  assert.ok(!existsSync(join(sw.h, "peer.save.prev")));
  assert.ok(!existsSync(join(sw.h, "peer.save.mesh.json")));
  assert.match(sw.out, /no longer this identity/);
});
