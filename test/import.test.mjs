// `mesh import <keyfile>` tests. No network; every identity is a throwaway in a temp home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { carrierAddressFromPublicKey, carrierIdFromPublicKey } from "@decentnetwork/peer";
import { createOutbox } from "../outbox.mjs";

const MESH = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "mesh");
const run = (home, args) => spawnSync(process.execPath, [MESH, ...args], { env: { ...process.env, DECENT_PEER_HOME: home }, encoding: "utf8" });
const FORMAT = "decent-peer-tox-keypair-v1";

// A key file exactly like the Beagle web app's "Download key file" (and peer.save): hex X25519 keys.
function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const hex = (b64u) => Buffer.from(b64u, "base64url").toString("hex");
  const pub = hex(publicKey.export({ format: "jwk" }).x), sec = hex(privateKey.export({ format: "jwk" }).d);
  return { format: FORMAT, publicKey: pub, secretKey: sec, userid: carrierIdFromPublicKey(Buffer.from(pub, "hex")) };
}
const keyFile = (dir, k, name = "key.json") => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify({ format: k.format, publicKey: k.publicKey, secretKey: k.secretKey }));
  return p;
};
const saved = (home) => JSON.parse(readFileSync(join(home, "peer.save"), "utf8"));
const noSecret = (r, ...keys) => { for (const k of keys) assert.ok(!(r.stdout + r.stderr).includes(k.secretKey), "the secret key is never printed"); };

test("import: checks the format, the key lengths and that publicKey belongs to secretKey", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  try {
    const k = newKey(), other = newKey();
    const cases = [
      ["not json", /not a readable JSON key file/],
      [JSON.stringify({ ...k, format: "something-else" }), /not a decent-peer-tox-keypair-v1 key file/],
      [JSON.stringify({ format: FORMAT, publicKey: k.publicKey.slice(2), secretKey: k.secretKey }), /publicKey must be 64 hex/],
      [JSON.stringify({ format: FORMAT, publicKey: k.publicKey, secretKey: "zz" + k.secretKey.slice(2) }), /secretKey must be 64 hex/],
      [JSON.stringify({ format: FORMAT, publicKey: other.publicKey, secretKey: k.secretKey }), /does not belong to secretKey/],
    ];
    for (const [body, err] of cases) {
      writeFileSync(join(home, "bad.json"), body);
      const r = run(home, ["import", join(home, "bad.json")]);
      assert.equal(r.status, 1, body); assert.match(r.stderr, err); noSecret(r, k, other);
      assert.ok(!existsSync(join(home, "peer.save")), "nothing installed");
    }
    assert.equal(run(home, ["import", join(home, "missing.json")]).status, 1);
    assert.match(run(home, ["import"]).stderr, /usage: mesh import <keyfile> \[--force\]/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("import: installs into an empty home, prints the userid (never the key); the same key again is a no-op", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  try {
    const k = newKey();
    // upper-case hex and extra fields are accepted; peer.save gets the canonical three fields
    writeFileSync(join(home, "k.json"), JSON.stringify({ format: FORMAT, publicKey: k.publicKey.toUpperCase(), secretKey: k.secretKey.toUpperCase(), name: "web" }));
    let r = run(home, ["import", join(home, "k.json")]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`userid  ${k.userid}`));
    assert.match(r.stdout, /start it with: mesh start/);
    assert.match(r.stdout, /two live copies of one ID split its messages/);
    noSecret(r, k);
    assert.deepEqual(saved(home), { format: FORMAT, publicKey: k.publicKey, secretKey: k.secretKey });
    assert.equal(statSync(join(home, "peer.save")).mode & 0o777, 0o600);
    r = run(home, ["import", keyFile(home, k)]);
    assert.equal(r.status, 0); assert.match(r.stdout, /already installed/); noSecret(r, k);
    assert.deepEqual(readdirSync(home).filter((f) => f.includes(".bak-")), [], "no backup for the same key");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("import: refuses to replace a different identity; --force keeps the old key as peer.save.bak-<time>", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  try {
    const old = newKey(), k = newKey();
    writeFileSync(join(home, "peer.save"), readFileSync(keyFile(home, old, "old.json")));
    const oldBytes = readFileSync(join(home, "peer.save"), "utf8");
    writeFileSync(join(home, "peer.save.friends.json"), "[\"old friends\"]");
    writeFileSync(join(home, "inbox.jsonl"), "{\"from\":\"X\",\"text\":\"history\"}\n");
    let r = run(home, ["import", keyFile(home, k)]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`already holds a different identity \\(userid ${old.userid}\\)`));
    assert.match(r.stderr, /--force/);
    noSecret(r, old, k);
    assert.equal(readFileSync(join(home, "peer.save"), "utf8"), oldBytes, "unchanged without --force");

    r = run(home, ["import", keyFile(home, k), "--force"]);
    assert.equal(r.status, 0, r.stderr); noSecret(r, old, k);
    assert.match(r.stdout, new RegExp(`userid  ${k.userid}`));
    const baks = readdirSync(home).filter((f) => /^peer\.save\.bak-/.test(f));
    assert.equal(baks.length, 1);
    assert.equal(readFileSync(join(home, baks[0]), "utf8"), oldBytes, "the backup is the old key, byte for byte");
    assert.equal(statSync(join(home, baks[0])).mode & 0o777, 0o600);
    assert.deepEqual(saved(home), { format: FORMAT, publicKey: k.publicKey, secretKey: k.secretKey });
    // the old identity's friend store moved aside with its key; message history stays
    assert.ok(!existsSync(join(home, "peer.save.friends.json")));
    assert.ok(readdirSync(home).some((f) => /^peer\.save\.friends\.json\.bak-/.test(f)));
    assert.ok(existsSync(join(home, "inbox.jsonl")));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("import: stops a running daemon first and says to start it again", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  // stand-in daemon: a process whose pid is in peerd.pid, as `mesh start` leaves it
  const d = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"], { stdio: "ignore" });
  try {
    await new Promise((r) => d.once("spawn", r));
    const old = newKey(), k = newKey();
    writeFileSync(join(home, "peer.save"), readFileSync(keyFile(home, old, "old.json")));
    writeFileSync(join(home, "peerd.pid"), String(d.pid));
    const exited = new Promise((r) => d.once("exit", r));
    const r = await new Promise((res) => {
      const p = spawn(process.execPath, [MESH, "import", keyFile(home, k), "--force"], { env: { ...process.env, DECENT_PEER_HOME: home } });
      let stdout = "", stderr = ""; p.stdout.on("data", (x) => (stdout += x)); p.stderr.on("data", (x) => (stderr += x));
      p.on("close", (status) => res({ status, stdout, stderr }));
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`stopped \\(pid ${d.pid}\\)`));
    assert.match(r.stdout, /the daemon was stopped; start it with: mesh start/);
    await exited;
    assert.equal(saved(home).publicKey, k.publicKey);
  } finally { d.kill("SIGKILL"); rmSync(home, { recursive: true, force: true }); }
});

// Friends as the Beagle web app writes them into the key file (beagle-web src/keyfile-friends.js).
function friendOf(nospam = 0) {
  const k = newKey();
  return { userid: k.userid, address: carrierAddressFromPublicKey(Buffer.from(k.publicKey, "hex"), nospam), address0: carrierAddressFromPublicKey(Buffer.from(k.publicKey, "hex"), 0) };
}
const store = (home) => JSON.parse(readFileSync(join(home, "peer.save.friends.json"), "utf8"));

test("import: a key file's friends come along: accepted ones as friend records, pending ones as friend requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  try {
    const k = newKey();
    const group = friendOf(4219816487), phone = friendOf(), asked = friendOf(77), unknown = friendOf(), other = friendOf(5);
    const friends = [
      { userid: group.userid, address: group.address, name: "work group" },
      { userid: phone.userid, name: "phone" },                       // accepted, no address: default address, nospam 0
      { userid: asked.userid, address: asked.address, pending: true },
      { userid: unknown.userid, pending: true },                     // pending without an address: cannot be asked
      { userid: phone.userid, name: "duplicate" },
      { userid: "0OIl-not-base58" }, null, "junk",
      { userid: other.userid, address: group.address },              // address of someone else: dropped, friend kept
    ];
    writeFileSync(join(home, "k.json"), JSON.stringify({ format: FORMAT, publicKey: k.publicKey, secretKey: k.secretKey, friends }));
    const r = run(home, ["import", join(home, "k.json")]);
    assert.equal(r.status, 0, r.stderr); noSecret(r, k);
    assert.match(r.stdout, /^WARNING: Only one copy of an identity may run at a time\. Close it in the Beagle web app/m);
    assert.match(r.stdout, /friends  5 in the key file: 3 added as friends, 1 pending request\(s\) queued again, 1 pending without an address, skipped/);
    assert.deepEqual(saved(home), { format: FORMAT, publicKey: k.publicKey, secretKey: k.secretKey }, "peer.save keeps only the key");

    const recs = store(home);
    assert.deepEqual(recs.map((x) => x.userid), [group.userid, phone.userid, other.userid]);
    const g = recs[0];
    assert.deepEqual({ pubkey: g.pubkey, address: g.address, nospam: g.nospam, name: g.name, status: g.status, acceptProof: g.acceptProof },
      { pubkey: group.userid, address: group.address, nospam: 4219816487, name: "work group", status: "offline", acceptProof: "local" });
    assert.ok(g.acceptedAt > 0);
    assert.equal(recs[1].address, phone.address0); assert.equal(recs[1].nospam, 0);
    assert.equal(recs[2].address, other.address0, "an address that is not theirs is replaced by their default address");
    assert.equal(statSync(join(home, "peer.save.friends.json")).mode & 0o777, 0o600);

    // The pending one is a friend line the daemon's outbox picks up on its first start.
    const lines = readFileSync(join(home, "outbox.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.type, l.to]), [["friend", asked.address]]);
    const calls = [];
    const ob = createOutbox({ peer: { friends: () => [], sendFriendRequest: async (to, hello) => { calls.push({ to, hello }); } }, home, hasExpress: false, tickMs: 20 });
    ob.tick();
    for (let i = 0; i < 100 && !calls.length; i++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 200)); // let it write its receipt and state before the home goes
    ob.stop();
    assert.equal(calls.length, 1); assert.equal(calls[0].to, asked.address); assert.match(calls[0].hello, /moved to the command line/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("import: the same identity again adds only the friends it does not have yet; a key file without friends adds none", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-import-"));
  try {
    const k = newKey(), a = friendOf(), b = friendOf();
    const file = (friends) => { writeFileSync(join(home, "k.json"), JSON.stringify({ format: FORMAT, publicKey: k.publicKey, secretKey: k.secretKey, ...(friends ? { friends } : {}) })); return join(home, "k.json"); };
    let r = run(home, ["import", file()]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(home, "peer.save.friends.json")), "no friends field: no friend store written");
    assert.doesNotMatch(r.stdout, /friends  /);
    r = run(home, ["import", file([{ userid: a.userid, address: a.address }])]);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /already installed/); assert.match(r.stdout, /1 added as friends/);
    r = run(home, ["import", file([{ userid: a.userid, address: a.address }, { userid: b.userid }])]);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 added as friends, 1 already here/);
    assert.deepEqual(store(home).map((x) => x.userid), [a.userid, b.userid]);
    r = run(home, ["import", file([{ userid: a.userid }])]);
    assert.match(r.stdout, /friends  1 in the key file: 1 already here/);
    assert.equal(store(home).length, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
