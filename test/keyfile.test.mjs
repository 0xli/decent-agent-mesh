// The key file and the --via session state (keyfile.mjs), and how peerd uses them.
// No network: peerd runs with UDP failing and every TCP connection except loopback
// refused (test/no-udp.mjs, test/tcp-ports.mjs), so it never reaches a real node.
//   - a failed write at mesh stop (disk full, no permission) leaves peer.save byte for byte
//   - a 0.4.3 peer.save with a meshState field: the state moves to peer.save.mesh.json,
//     peer.save becomes the keypair only, same key
//   - peer.save missing (or damaged) with peer.save.prev / .bak-* there: no start, no new key
//   - a local start/stop round trip keeps the userid; friends from the session state
//     reach the local friend store; the identity's files are mode 600
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nacl from "tweetnacl";
import {
  checkKeyFile, keyBackups, mergeMeshFriends, readMeshState, saveMeshState, secureFiles, sessionBlob, writeAtomic,
  KEY_FORMAT, MESH_FILE, MESH_FORMAT,
} from "../keyfile.mjs";

const { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } = fs;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "mesh-keyfile-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u8) => Buffer.from(u8).toString("hex");
const newHome = () => mkdtempSync(join(ROOT, "h-"));
function newKey() {
  const k = nacl.box.keyPair();
  const doc = { format: KEY_FORMAT, publicKey: hex(k.publicKey), secretKey: hex(k.secretKey) };
  return { ...doc, doc, blob: JSON.stringify(doc, null, 2) + "\n" };
}
const friendRec = (pubkey, name) => ({ pubkey, userid: pubkey, address: `${pubkey}addr`, name, status: "offline", acceptedAt: 1, acceptProof: "local" });
const state = (friends, extra = {}) => ({ v: 1, friends: JSON.stringify(friends), profile: { name: "via" }, ...extra });
const mode = (p) => statSync(p).mode & 0o777;
const tmps = (h) => readdirSync(h).filter((n) => n.includes(".tmp-"));

/** An fs whose `op` throws `code` on a path matching `match` (or a file descriptor opened on one). */
function failing(op, code, match = () => true) {
  const fds = new Map();
  const pathOf = (x) => (typeof x === "number" ? fds.get(x) ?? "" : String(x));
  return { ...fs,
    openSync: (...a) => {
      if (op === "openSync" && match(String(a[0]))) throw Object.assign(new Error(`${code}: injected openSync failure`), { code });
      const fd = fs.openSync(...a); fds.set(fd, String(a[0])); return fd;
    },
    [op === "openSync" ? "_unused" : op]: (...a) => {
      if (match(pathOf(a[0]))) throw Object.assign(new Error(`${code}: injected ${op} failure`), { code });
      return fs[op](...a);
    },
  };
}

test("a write failure at mesh stop leaves peer.save byte for byte (and no temp file)", () => {
  // Every step of the atomic write, failing in turn: create, write (disk full), fsync, chmod, rename.
  const cases = [["openSync", "EACCES"], ["writeFileSync", "ENOSPC"], ["fsyncSync", "EIO"], ["chmodSync", "EPERM"], ["renameSync", "EACCES"]];
  for (const legacy of [false, true]) {
    for (const [op, code] of cases) {
      const h = newHome(), k = newKey();
      // A 0.4.3 home has the state in peer.save: then peer.save is rewritten too, and must survive that failing.
      const before = legacy ? JSON.stringify({ ...k.doc, meshState: state([friendRec("A", "a")]) }, null, 2) + "\n" : k.blob;
      writeFileSync(join(h, "peer.save"), before, { mode: 0o600 });
      // Fail on peer.save's own temp file when migrating, else on the state file's.
      const target = legacy ? (p) => p.includes("peer.save.tmp-") : (p) => p.includes(`${MESH_FILE}.tmp-`);
      assert.throws(() => saveMeshState(h, k.publicKey, state([friendRec("B", "b")]), { fs: failing(op, code, target) }), new RegExp(code), `${op} ${legacy}`);
      assert.equal(readFileSync(join(h, "peer.save"), "utf8"), before, `peer.save unchanged after ${op} ${code} (legacy=${legacy})`);
      assert.deepEqual(tmps(h), [], `no temp file left after ${op}`);
      assert.ok(!existsSync(join(h, "peer.save.prev")), "nothing moved aside");
      if (legacy) {
        // The new state is safe in peer.save.mesh.json, and wins over the stale field.
        assert.equal(readMeshState(h, k.publicKey).source, MESH_FILE);
        assert.equal(JSON.parse(readMeshState(h, k.publicKey).meshState.friends)[0].pubkey, "B");
      } else assert.ok(!existsSync(join(h, MESH_FILE)));
    }
  }
  // writeAtomic over an existing file: the old content on failure, the new one on success.
  const h = newHome(), p = join(h, "f");
  writeFileSync(p, "old");
  assert.throws(() => writeAtomic(p, "new", { fs: failing("renameSync", "EXDEV") }));
  assert.equal(readFileSync(p, "utf8"), "old");
  writeAtomic(p, "new");
  assert.equal(readFileSync(p, "utf8"), "new");
  assert.equal(mode(p), 0o600);
});

test("the real session client: a home it cannot write to at mesh stop keeps peer.save", async () => {
  if (process.getuid?.() === 0) return;   // root writes anywhere
  const h = newHome(), k = newKey();
  writeFileSync(join(h, "peer.save"), k.blob, { mode: 0o600 });
  const { out, code } = await viaSession(h, (kk) => ({ ok: true, publicKey: kk, meshState: state([friendRec("F", "f")]) }), { beforeStop: () => fs.chmodSync(h, 0o500) });
  fs.chmodSync(h, 0o700);
  assert.equal(code, 0);
  assert.equal(readFileSync(join(h, "peer.save"), "utf8"), k.blob, "peer.save byte for byte");
  assert.match(out, /could not keep the session's state \(EACCES/);
  assert.match(out, /peer.save is unchanged/);
  assert.ok(!existsSync(join(h, "peer.save.prev")));
  assert.deepEqual(tmps(h), []);
});

test("migration from a 0.4.3 peer.save that carries meshState", async () => {
  const h = newHome(), k = newKey();
  const old = state([friendRec("OLD", "old")], { announceKey: "{\"k\":1}" });
  writeFileSync(join(h, "peer.save"), JSON.stringify({ ...k.doc, meshState: old }, null, 2) + "\n", { mode: 0o644 });
  // Before any stop: the old field is read, and a session opens with it.
  assert.deepEqual(readMeshState(h, k.publicKey), { meshState: old, source: "peer.save" });
  const b = sessionBlob(h);
  assert.deepEqual(JSON.parse(b.blob.toString()).meshState, old);
  assert.equal(b.source, "peer.save");
  // A state file of another identity is ignored.
  writeFileSync(join(h, MESH_FILE), JSON.stringify({ format: MESH_FORMAT, publicKey: newKey().publicKey, meshState: state([]) }));
  assert.equal(readMeshState(h, k.publicKey).source, "peer.save");

  // mesh stop through the real session client: the state goes to peer.save.mesh.json, peer.save is the keypair only.
  const next = state([friendRec("OLD", "old"), friendRec("NEW", "new")]);
  const r = await viaSession(h, (pk) => ({ ok: true, publicKey: pk, meshState: next }));
  assert.equal(r.opened.meshState.friends, old.friends, "the session opened with the 0.4.3 state");
  assert.match(r.out, /taken out of peer.save/);
  const now = JSON.parse(readFileSync(join(h, "peer.save"), "utf8"));
  assert.deepEqual(now, k.doc, "same keypair, nothing else");
  const m = JSON.parse(readFileSync(join(h, MESH_FILE), "utf8"));
  assert.equal(m.format, MESH_FORMAT);
  assert.equal(m.publicKey, k.publicKey);
  assert.deepEqual(m.meshState, next);
  assert.ok(!JSON.stringify(m).includes(k.secretKey), "no secret key in the state file");
  assert.equal(mode(join(h, "peer.save")), 0o600);
  assert.equal(mode(join(h, MESH_FILE)), 0o600);
  assert.ok(!existsSync(join(h, "peer.save.prev")));

  // The next session opens with the new state; its stop leaves peer.save alone (no second rewrite).
  const ino = statSync(join(h, "peer.save")).ino;
  const r2 = await viaSession(h, (pk) => ({ ok: true, publicKey: pk, meshState: next }));
  assert.equal(r2.opened.meshState.friends, next.friends);
  assert.equal(r2.opened.secretKey, k.secretKey);
  assert.equal(statSync(join(h, "peer.save")).ino, ino, "peer.save not rewritten");
  assert.doesNotMatch(r2.out, /taken out of peer.save/);
});

test("peer.save missing or damaged while another key file is there: no start, no new identity", () => {
  const peerd = (h) => spawnSync(process.execPath, [join(REPO, "peerd.mjs")], { env: offlineEnv(h), encoding: "utf8", timeout: 20000 });
  // Missing, with .prev (what 0.4.3 left after a failed write).
  const h = newHome(), k = newKey();
  writeFileSync(join(h, "peer.save.prev"), k.blob, { mode: 0o600 });
  assert.throws(() => checkKeyFile(h), /peer\.save is missing, but .*peer\.save\.prev is here.*cp -p/s);
  let p = peerd(h);
  assert.equal(p.status, 1, p.stdout + p.stderr);
  assert.match(p.stdout, /not started: .*peer\.save is missing/);
  assert.ok(!existsSync(join(h, "peer.save")), "no new key file");
  assert.ok(!existsSync(join(h, "peerd.pid")));
  assert.ok(!p.stdout.includes(k.secretKey), "no key in the output");

  // `mesh start` reports it, and creates nothing.
  const m = spawnSync(process.execPath, [join(REPO, "mesh"), "start"], { env: offlineEnv(h), encoding: "utf8", timeout: 30000 });
  assert.equal(m.status, 1);
  assert.match(m.stderr, /peer\.save is missing/);
  assert.ok(!existsSync(join(h, "peer.save")));

  // A partial temp file left by a 0.4.3 failed write, newer than .prev: listed, but the hint names .prev.
  writeFileSync(join(h, "peer.save.tmp-123"), k.blob.slice(0, 20));
  fs.utimesSync(join(h, "peer.save.prev"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.throws(() => checkKeyFile(h), (e) => /peer\.save\.tmp-123/.test(e.message) && /newest one that reads as a key file is \S*peer\.save\.prev\./.test(e.message) && /cp -p '[^']*peer\.save\.prev'/.test(e.message));
  // Nothing readable: no cp suggested.
  const h4 = newHome();
  writeFileSync(join(h4, "peer.save.prev"), "");
  assert.throws(() => checkKeyFile(h4), (e) => /None of them reads as a key file\. Restore peer\.save from your own copy of it, or move that file out of/.test(e.message) && !/cp -p/.test(e.message));

  // A .bak-* (from mesh import --force) counts too.
  const h2 = newHome();
  writeFileSync(join(h2, "peer.save.bak-2026-12-20T00-00-00-000Z"), k.blob);
  assert.deepEqual(keyBackups(h2), ["peer.save.bak-2026-12-20T00-00-00-000Z"]);
  assert.throws(() => checkKeyFile(h2), /bak-2026/);

  // A damaged peer.save (empty, not JSON): the SDK would replace it with a new key. Refused, file untouched.
  for (const junk of ["", "{\"format\":\"decent-peer-tox-keypair-v1\",\"publicKey\":\"ab", "not json"]) {
    const h3 = newHome();
    writeFileSync(join(h3, "peer.save"), junk);
    assert.throws(() => checkKeyFile(h3), new RegExp(`not a readable .*Restore peer\\.save from your own copy of it, or move ${h3.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/peer\\.save out of`, "s"));
    p = peerd(h3);
    assert.equal(p.status, 1);
    assert.equal(readFileSync(join(h3, "peer.save"), "utf8"), junk, "damaged file left as it was");
  }
  // No key file of any kind: a new identity may be made.
  assert.deepEqual(checkKeyFile(newHome()), { exists: false });
});

test("local start/stop keeps the userid; the session's friends reach the local store; files are 600", async () => {
  const h = newHome();
  // First start: no key file of any kind, so peerd makes one (mode 600 through the umask).
  const a = await runPeerd(h);
  assert.ok(a.userid);
  assert.equal(mode(join(h, "peer.save")), 0o600);
  const key1 = readFileSync(join(h, "peer.save"), "utf8");
  // Second start: same key, same userid.
  const b = await runPeerd(h);
  assert.equal(b.userid, a.userid);
  assert.equal(readFileSync(join(h, "peer.save"), "utf8"), key1);

  // A --via session left two friends; the local store has one of them (with its own record) and another.
  const pk = JSON.parse(key1).publicKey;
  writeFileSync(join(h, "peer.save.friends.json"), JSON.stringify([friendRec("LOCAL", "local"), friendRec("BOTH", "local copy")]), { mode: 0o644 });
  writeFileSync(join(h, MESH_FILE), JSON.stringify({ format: MESH_FORMAT, publicKey: pk, meshState: state([friendRec("BOTH", "via copy"), friendRec("VIA", "via")]) }));
  const c = await runPeerd(h);
  assert.equal(c.userid, a.userid);
  assert.match(c.log, /1 friend\(s\) from the last --via session added/);
  const store = JSON.parse(readFileSync(join(h, "peer.save.friends.json"), "utf8"));
  assert.deepEqual(store.map((f) => f.pubkey).sort(), ["BOTH", "LOCAL", "VIA"]);
  assert.equal(store.find((f) => f.pubkey === "BOTH").name, "local copy", "a friend already here is left alone");
  for (const f of ["peer.save", "peer.save.friends.json", MESH_FILE]) assert.equal(mode(join(h, f)), 0o600, f);
  // Merged once: nothing new the next time.
  assert.equal(mergeMeshFriends(h, pk), 0);
  assert.equal(readFileSync(join(h, "peer.save"), "utf8"), key1, "peer.save never rewritten by a local start");
  assert.ok(!c.log.includes(JSON.parse(key1).secretKey), "no key in the log");
});

test("secureFiles: only the identity's files, only regular files", () => {
  const h = newHome();
  for (const f of ["peer.save", "peer.save.friends.json", "peer.save.bak-x", "inbox.jsonl"]) writeFileSync(join(h, f), "{}", { mode: 0o644 });
  fs.symlinkSync(join(h, "inbox.jsonl"), join(h, "announce-data-key.json"));
  secureFiles(h);
  assert.equal(mode(join(h, "peer.save")), 0o600);
  assert.equal(mode(join(h, "peer.save.friends.json")), 0o600);
  assert.equal(mode(join(h, "peer.save.bak-x")), 0o600);
  assert.equal(mode(join(h, "inbox.jsonl")), 0o644, "not a key or state file: left alone, even through a symlink");
});

// ---- helpers ----

function offlineEnv(h) {
  return { ...process.env, DECENT_PEER_HOME: h, AGENT_NAME: "kf", MESH_TEST_TCP: "loopbackonly",
    NODE_OPTIONS: `--import ${join(REPO, "test/no-udp.mjs")} --import ${join(REPO, "test/tcp-ports.mjs")}` };
}

/** peerd on `h` with no network, until status.json has its userid; then SIGTERM. */
async function runPeerd(h) {
  writeFileSync(join(h, "config.json"), JSON.stringify({ bootstrapNodes: [{ host: "127.0.0.1", port: 9, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }], expressNodes: [] }));
  try { rmSync(join(h, "status.json")); } catch {}
  const p = spawn(process.execPath, [join(REPO, "peerd.mjs")], { cwd: REPO, env: offlineEnv(h), stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  p.stdout.on("data", (d) => { log += d; }); p.stderr.on("data", (d) => { log += d; });
  let s = null;
  for (let i = 0; i < 300 && p.exitCode === null; i++) {
    try { s = JSON.parse(readFileSync(join(h, "status.json"), "utf8")); if (s.userid && s.pid === p.pid) break; } catch {}
    await sleep(100);
  }
  p.kill("SIGTERM");
  const code = await new Promise((r) => (p.exitCode !== null ? r(p.exitCode) : p.on("exit", r)));
  assert.equal(code, 0, log);
  return { userid: s?.userid, log };
}

/** session-client.mjs on `h` against a fake bridge; stop answers with answer(publicKey). */
async function viaSession(h, answer, { beforeStop } = {}) {
  let opened = null;
  const { createServer } = await import("node:http");
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const j = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.method === "POST") { opened = JSON.parse(body); return j({ ok: true, session: "S".repeat(32), userid: "U", address: "A", friends: [] }); }
      if (req.method === "GET") return setTimeout(() => j({ ok: true, events: [], next: 0, status: {}, friends: [] }), 200);
      if (req.method === "DELETE") return j(answer(opened.publicKey.toLowerCase()));
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const c = spawn(process.execPath, [join(REPO, "session-client.mjs")], { cwd: REPO, env: { ...process.env, DECENT_PEER_HOME: h, MESH_VIA: `http://127.0.0.1:${srv.address().port}` }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 50 && !/session open/.test(out); i++) await sleep(100);
  beforeStop?.();
  c.kill("SIGTERM");
  const code = await new Promise((r) => c.on("exit", r));
  srv.close();
  return { opened, out, code };
}
