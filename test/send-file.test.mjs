// `mesh send-file`: the outbox job (files-send.mjs), the receiver's copy check (commands.mjs)
// and the command line. A peer double, no network. Run: npm test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOutbox as create, OUTBOX_COMMANDS, fileSummary } from "../outbox.mjs";
import { inlineEnvelope, keepsFiles, savesFiles, MAIL_HARD_MAX, MAIL_LIMIT_TTL_MS, PHONE_FILE_MAX, PHONE_LIVE_PROVEN, wrappedInlineBytes } from "../files-send.mjs";
import { safeFileName, saveIncomingFile } from "../commands.mjs";

const MESH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mesh");
const live = [], dirs = [];
const createOutbox = (o) => { const ob = create(o); live.push(ob); return ob; };
afterEach(() => { for (const ob of live.splice(0)) ob.stop(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 4000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}
const jsonl = (f) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const sha = (b) => createHash("sha256").update(b).digest("hex");
function home() {
  const dir = mkdtempSync(join(tmpdir(), "mesh-sendfile-"));
  dirs.push(dir);
  const file = (name, content) => { const p = join(dir, name); writeFileSync(p, content); return p; };
  const put = (...cmds) => { for (const c of cmds) appendFileSync(join(dir, "outbox.jsonl"), JSON.stringify(c) + "\n"); };
  return { dir, file, put, sent: () => jsonl(join(dir, "sent.jsonl")), dead: () => jsonl(join(dir, "deadletter.jsonl")),
    state: () => JSON.parse(readFileSync(join(dir, ".outbox.state.json"), "utf8")) };
}
const B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"; // a JS peer (agent-mesh)
const N = "NNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN"; // a Beagle phone app
const fast = { tickMs: 20, retryBaseMs: 100, retryMaxMs: 400, sendFile: { inlineAckMs: 50 } };

// A peer double. transfer(): what our direct transfer does ("complete", a cancel reason, or null
// for no slot); inline(): what sendTextUntilAck does. Both are called once per attempt.
function fakePeer({ friends, transfer = () => "complete", inline = async () => ({ delivery: "offline" }), phoneInline = async () => ({ delivery: "acked" }) } = {}) {
  const calls = [], on = {};
  const fr = friends ?? [{ pubkey: B, userid: B, status: "online", protoVersion: 2 }];
  return {
    calls, fr,
    friends: () => fr.map((f) => ({ ...f })),
    isNativeFriend: (id) => id === N,
    onFileProgress: (cb) => { on.progress = cb; },
    onFileComplete: (cb) => { on.complete = cb; },
    onFileCancel: (cb) => { on.cancel = cb; },
    sendFile(to, data, o) {
      const what = transfer();
      calls.push({ fn: "transfer", to, name: o.name, fileId: o.fileId, bytes: data.length });
      if (what === null) return null;
      setTimeout(() => {
        if (what !== "no-response") on.progress?.({ friendId: to, fileId: o.fileId, received: Math.floor(data.length / 2), total: data.length, sending: true });
        if (what === "complete") on.complete?.({ friendId: to, fileId: o.fileId, name: o.name, size: data.length, sending: true });
        else on.cancel?.({ friendId: to, fileId: o.fileId, sending: true, ...(what === "kill" ? {} : { reason: what }) });
      }, 5);
      return o.fileId;
    },
    async sendTextUntilAck(to, text, o) { calls.push({ fn: "inline", to, text, deliveryId: o?.deliveryId }); return inline(to, text, o); },
    async sendInlineFile(to, o) { calls.push({ fn: "native-inline", to, name: o.name }); return phoneInline(to, o); },
    sendText: async () => ({ delivery: "acked" }),
  };
}

test("send-file is an outbox command, and the daemon says so in status.json", () => {
  assert.ok(OUTBOX_COMMANDS.includes("send-file"));
  const node = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  assert.match(node, /commands: OUTBOX_COMMANDS/);
  assert.match(node, /version: MESH_VERSION/);
});

test("friend online: a direct transfer; an agent that acknowledges every byte is 'delivered', kept unconfirmed; nothing inline", async () => {
  const h = home(), peer = fakePeer();
  const p = h.file("会议纪要 2026.md", "# notes\n".repeat(2000));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: p, name: "会议纪要 2026.md", ref: "r1" });
  await until(() => h.sent().length === 1, 4000, "receipt");
  const [r] = h.sent();
  assert.equal(r.delivery, "delivered"); assert.equal(r.kept, "unconfirmed"); assert.equal(r.via, "transfer"); assert.equal(r.ref, "r1");
  assert.equal(r.name, "会议纪要 2026.md"); assert.equal(r.bytes, 16000); assert.equal(r.sha256, sha(readFileSync(p)));
  assert.deepEqual(r.tried, ["transfer"]);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["transfer"]);
  assert.equal(peer.calls[0].fileId, r.sha256, "the transfer is keyed by the file's sha256, so a re-offer resumes");
});

test("friend offline: inline through the mail server; the envelope is peer.sendInlineFile's, byte for byte", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }] });
  const p = h.file("a.txt", "hello file");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: p, ref: "r2" });
  await until(() => h.sent().length === 1);
  const [r] = h.sent();
  assert.equal(r.delivery, "mail-server"); assert.equal(r.via, "mail-server");
  assert.deepEqual(peer.calls.map((c) => c.fn), ["inline"]);
  assert.equal(peer.calls[0].text, JSON.stringify({ data: Buffer.from("hello file").toString("base64"), fileExtension: ".txt", fileName: "a", type: "text" }));
  assert.equal(inlineEnvelope("a.txt", Buffer.from("hello file")), peer.calls[0].text);
});

test("friend offline, its client picks it up at once and sends the receipt: an agent is 'delivered', a phone app 'received'", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2, platform: "linux", appVersion: "peer-0.1.197" }, { pubkey: N, status: "offline", platform: "ios", appVersion: "beagle-1.8.65" }], inline: async () => ({ delivery: "acked" }) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("x.bin", "x"), ref: "r3" });
  await until(() => h.sent().length === 1);
  assert.equal(h.sent()[0].delivery, "delivered", "an agent-mesh before 0.4.5 confirms an inline file and drops it");
  assert.equal(h.sent()[0].kept, "unconfirmed"); assert.equal(h.sent()[0].via, "mail-server");
  h.put({ type: "send-file", to: N, path: h.file("y.png", "y"), ref: "r3b" });
  await until(() => h.sent().length === 2);
  assert.equal(h.sent()[1].delivery, "received"); assert.equal(h.sent()[1].kept, "yes");
});

test("row 9 of the live table (12-25), kept for good: an agent-mesh 0.4.4 receiver acknowledges a whole transfer and drops the file -> never 'received'", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, status: "online", protoVersion: 2, platform: "darwin", appVersion: "peer-0.1.197" }] });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("old-0.4.4.md", "x".repeat(14_000)), ref: "row9" });
  await until(() => h.sent().length === 1);
  assert.equal(h.sent()[0].via, "transfer");
  assert.notEqual(h.sent()[0].delivery, "received");
  assert.equal(h.sent()[0].delivery, "delivered"); assert.equal(h.sent()[0].kept, "unconfirmed");
  for (const platform of ["darwin", "linux", "win32", "js", "agent", undefined]) assert.equal(keepsFiles({ platform }), false, String(platform));
  for (const platform of ["ios", "android", "iOS"]) assert.equal(keepsFiles({ platform }), true, platform);
});

test("the transfer ends half way (friend gone): the same file goes inline once; one delivery id for every inline try", async () => {
  let n = 0;
  const h = home(), peer = fakePeer({ transfer: () => "peer-offline", inline: async () => { if (n++ === 0) throw new Error("express POST lens failed status=502"); return { delivery: "offline" }; } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("big.bin", Buffer.alloc(50_000, 7)), ref: "r4" });
  await until(() => h.sent().length === 1, 5000);
  const inl = peer.calls.filter((c) => c.fn === "inline");
  assert.equal(inl.length, 2);
  assert.equal(inl[0].deliveryId, inl[1].deliveryId, "a retry is the same message to the receiving SDK");
  assert.deepEqual(h.sent()[0].tried, ["transfer", "inline"]);
});

test("over the mail server's limit, friend offline: kept, said why, and sent the moment the friend comes online", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }],
    inline: async () => { throw new Error("express POST lens.beagle.chat:443 failed status=413"); } });
  // A back-off far past the test: only the friend coming online can start the second attempt.
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: B, path: h.file("3mb.bin", Buffer.alloc(3_000_000, 1)), ref: "r5" });
  await until(() => h.state().queue[0]?.lastError, 4000, "first attempt");
  const job = h.state().queue[0];
  assert.match(job.lastError, /over the mail server's limit .*kept until the friend is online/);
  assert.equal(job.waitOnline, true);
  await sleep(200);
  assert.equal(peer.calls.length, 1, "no second post to a server that refused it");
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 4000, "receipt after the friend came online");
  assert.equal(h.sent()[0].delivery, "delivered"); assert.equal(h.sent()[0].via, "transfer");
  assert.deepEqual(peer.calls.map((c) => c.fn), ["inline", "transfer"]);
});

test("a mail server refusal is remembered 24 h: a file as large is not uploaded again, a smaller one still goes, an old memory is ignored", async () => {
  const C1 = "C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1", C2 = "C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2C2";
  const C3 = "C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3C3", C4 = "C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4C4";
  const LIMIT = 3_500_000; // encoded bytes this double's "server" takes
  const h = home(), peer = fakePeer({
    friends: [B, C1, C2, C3, C4].map((id) => ({ pubkey: id, userid: id, status: "offline", protoVersion: 2 })),
    inline: async (to, text) => { if (text.length > LIMIT) throw new Error("express POST lens.beagle.chat:443 failed status=413"); return { delivery: "offline" }; } });
  const posts = () => peer.calls.filter((c) => c.fn === "inline");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  const memo = join(h.dir, "mail-limit.json");

  // 1. The first file over the limit is uploaded once and refused; the refusal is kept (0600).
  h.put({ type: "send-file", to: B, path: h.file("3mb.bin", Buffer.alloc(3_000_000, 1)), ref: "m1" });
  await until(() => h.state().queue.find((j) => j.cmd.ref === "m1")?.lastError, 4000, "first refusal");
  assert.equal(posts().length, 1);
  const kept = JSON.parse(readFileSync(memo, "utf8"));
  assert.equal(kept.refusedBytes, posts()[0].text.length);
  assert.equal(statSync(memo).mode & 0o777, 0o600);

  // 2. A larger file to another friend: not uploaded at all, kept for a direct transfer.
  h.put({ type: "send-file", to: C1, path: h.file("4mb.bin", Buffer.alloc(4_000_000, 2)), ref: "m2" });
  await until(() => h.state().queue.find((j) => j.cmd.ref === "m2")?.lastError, 4000, "second job");
  const j2 = h.state().queue.find((j) => j.cmd.ref === "m2");
  assert.match(j2.lastError, /over the mail server's limit .*kept until the friend is online/);
  assert.equal(j2.waitOnline, true);
  assert.equal(posts().length, 1, "no second upload of a size the server refused");

  // 3. A smaller file still goes to the mail server.
  h.put({ type: "send-file", to: C2, path: h.file("1mb.bin", Buffer.alloc(1_000_000, 3)), ref: "m3" });
  await until(() => h.sent().some((r) => r.ref === "m3"), 4000, "small file stored");
  assert.equal(h.sent().find((r) => r.ref === "m3").delivery, "mail-server");
  assert.equal(posts().length, 2);
  assert.ok(existsSync(memo), "a smaller post does not clear what was refused");

  // 4. A refusal older than 24 h is not trusted: the next large file is tried again.
  writeFileSync(memo, JSON.stringify({ refusedBytes: kept.refusedBytes, at: Date.now() - MAIL_LIMIT_TTL_MS - 1000 }));
  h.put({ type: "send-file", to: C3, path: h.file("4mb-b.bin", Buffer.alloc(4_000_000, 4)), ref: "m4" });
  await until(() => posts().length === 3, 4000, "old memory ignored");

  await until(() => h.state().queue.find((j) => j.cmd.ref === "m4")?.lastError, 4000, "refused again");
  assert.ok(Date.now() - JSON.parse(readFileSync(memo, "utf8")).at < 60_000, "the new refusal is remembered afresh");

  // 5. After the memory ran out, the server took a size it once refused (limit raised): forgotten.
  writeFileSync(memo, JSON.stringify({ refusedBytes: 2_000_000, at: Date.now() - MAIL_LIMIT_TTL_MS - 1000 }));
  h.put({ type: "send-file", to: C4, path: h.file("2mb.bin", Buffer.alloc(2_000_000, 5)), ref: "m5" });
  await until(() => h.sent().some((r) => r.ref === "m5"), 4000, "post above the old memory");
  assert.equal(existsSync(memo), false);
});

test("a remembered mail server refusal does not hold back a live inline message to a friend who is online", async () => {
  const h = home();
  writeFileSync(join(h.dir, "mail-limit.json"), JSON.stringify({ refusedBytes: 1000, at: Date.now() }));
  const peer = fakePeer({ transfer: () => null, inline: async () => ({ delivery: "acked" }) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("live.bin", Buffer.alloc(50_000, 6)), ref: "l1" });
  await until(() => h.sent().length === 1, 4000);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["transfer", "inline"]);
  assert.equal(h.sent()[0].via, "live");
});

test("past the mail server's hard cap nothing is posted at all", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }] });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: B, path: h.file("13mb.bin", Buffer.alloc(Math.ceil(MAIL_HARD_MAX * 3 / 4) + 10, 2)), ref: "r6" });
  await until(() => h.state().queue[0]?.lastError, 4000);
  assert.equal(peer.calls.length, 0);
});

test("a friend that is online and keeps refusing is not retried in a loop", async () => {
  const h = home(), peer = fakePeer({ transfer: () => "no-response", inline: async () => { throw new Error("failed status=413"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 300, retryMaxMs: 300 }).start();
  h.put({ type: "send-file", to: B, path: h.file("f.bin", "data"), ref: "r7" });
  await sleep(500);
  assert.ok(peer.calls.filter((c) => c.fn === "transfer").length <= 3, `${peer.calls.length} calls`);
});

test("a small file to a phone uses inline", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: N, status: "online", platform: "android" }] });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("p.png", "png"), ref: "r8" });
  await until(() => h.sent().length === 1);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["native-inline"]);
  assert.equal(h.sent()[0].delivery, "received");
});

test("bad commands: dead letter with the ref, never retried", async () => {
  const h = home(), peer = fakePeer();
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: join(h.dir, "nope"), ref: "d1" }, { type: "send-file", to: B, path: h.file("empty", ""), ref: "d2" },
    { type: "send-file", to: "X".repeat(44), path: h.file("ok", "1"), ref: "d3" }, { type: "send-file", to: B, ref: "d4" });
  await until(() => h.dead().length === 4);
  assert.deepEqual(h.dead().map((d) => [d.ref, d.error.split(":")[0]]).sort(),
    [["d1", "file not found"], ["d2", "file is empty"], ["d3", "Not a friend"], ["d4", "send-file has no path"]]);
  assert.equal(peer.calls.length, 0);
});

test("texts to the same friend do not wait behind a file", async () => {
  const h = home(), peer = fakePeer();
  peer.sendFile = (to, data, o) => { peer.calls.push({ fn: "transfer" }); return o.fileId; }; // never ends
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("slow.bin", "x"), ref: "s1" }, { type: "send", to: B, text: "hi" });
  await until(() => h.sent().some((r) => r.type === "send"), 3000, "the text");
});

// ---- receiving ------------------------------------------------------------------------------
const rpeer = { friends: () => [{ pubkey: B, status: "online" }, { pubkey: N, status: "online" }] };

test("receiver: the same file from the same friend twice (a transfer, then the mail server) is kept once", () => {
  const h = home();
  const data = Buffer.from("the 14 KB text".repeat(1000));
  const p1 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "会议纪要.md", data, via: "transfer" });
  const p2 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "会议纪要.md", data, via: "inline offline" });
  assert.equal(p1, p2);
  assert.equal(readdirSync(join(h.dir, "downloads")).length, 1);
  assert.equal(jsonl(join(h.dir, "inbox.jsonl")).length, 1);
  assert.match(p1, /会议纪要\.md$/);
  // Another friend, or other bytes: a file of its own.
  saveIncomingFile({ peer: rpeer, home: h.dir, from: N, name: "会议纪要.md", data, via: "transfer" });
  saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "会议纪要.md", data: Buffer.from("v2"), via: "transfer" });
  assert.equal(readdirSync(join(h.dir, "downloads")).length, 3);
  // The kept copy deleted by the user: a new copy is kept again.
  rmSync(p1);
  const p3 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "会议纪要.md", data, via: "transfer" });
  assert.ok(existsSync(p3));
});

test("file names: any script, spaces and emoji survive; no path parts, leading dots or control characters", () => {
  assert.equal(safeFileName("会议纪要 2026.md"), "会议纪要 2026.md");
  assert.equal(safeFileName("🐶 dog photo.PNG"), "🐶 dog photo.PNG");
  assert.equal(safeFileName("👨‍👩‍👧 family.jpg"), "👨‍👩‍👧 family.jpg", "a joined emoji stays whole");
  assert.equal(safeFileName("Отчёт март.pdf"), "Отчёт март.pdf");
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Users\\x\\.ssh\\id"), "id");
  assert.equal(safeFileName("...hidden"), "hidden");
  assert.equal(safeFileName("a\u0000b\u0007c\u001b.txt"), "abc.txt");
  assert.equal(safeFileName("invoice\u202Efdp.exe"), "invoicefdp.exe", "no right-to-left override");
  assert.equal(safeFileName("a<b>c:d\"e|f?g*h.txt"), "a_b_c_d_e_f_g_h.txt");
  assert.equal(safeFileName(" name . "), "name");
  assert.equal(safeFileName(""), "file");
  const long = safeFileName("中".repeat(200) + ".md");
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith(".md"));
});

// ---- command line -----------------------------------------------------------------------------
const run = (dir, args) => spawnSync(process.execPath, [MESH, ...args], { env: { ...process.env, DECENT_PEER_HOME: dir }, encoding: "utf8" });
function cliHome({ commands, version } = {}) {
  const h = home();
  writeFileSync(join(h.dir, "friends.json"), JSON.stringify([{ pubkey: B, userid: B, name: "Noor", status: "online" }]));
  if (commands !== undefined) {
    writeFileSync(join(h.dir, "peerd.pid"), String(process.pid)); // "running": this test process is alive
    writeFileSync(join(h.dir, "status.json"), JSON.stringify({ online: true, ts: new Date().toISOString(), pid: process.pid,
      ...(commands ? { commands } : {}), ...(version ? { version } : {}) }));
  }
  return h;
}

test("cli: a running daemon that does not know send-file -> refused, nothing queued", () => {
  const h = cliHome({ commands: null });
  const r = run(h.dir, ["send-file", B, h.file("n.md", "x")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not queued: the running daemon \(agent-mesh 0\.4\.7 or older\) does not know "send-file".*mesh restart/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
});

test("cli: no daemon running -> queued, and it says the file is not sent (exit 2)", () => {
  const h = cliHome();
  const r = run(h.dir, ["send-file", B, h.file("n.md", "x")]);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^not sent yet: "n\.md" \(1 bytes\) -> Noor .* the daemon is not running/);
  const [cmd] = jsonl(join(h.dir, "outbox.jsonl"));
  assert.equal(cmd.type, "send-file"); assert.equal(cmd.name, "n.md"); assert.match(cmd.ref, /^[0-9a-f]{12}$/);
});

test("cli: not a friend, a missing or empty file -> refused before anything is queued", () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS });
  assert.match(run(h.dir, ["send-file", "Z".repeat(44), h.file("a", "1")]).stderr, /is not a friend/);
  assert.match(run(h.dir, ["send-file", B, join(h.dir, "missing")]).stderr, /file not found/);
  assert.match(run(h.dir, ["send-file", B, h.file("e", "")]).stderr, /empty/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
});

async function cliWith(h, args, answer) {
  const p = spawn(process.execPath, [MESH, ...args], { env: { ...process.env, DECENT_PEER_HOME: h.dir } });
  let stdout = ""; p.stdout.on("data", (d) => { stdout += d; });
  const before = jsonl(join(h.dir, "outbox.jsonl")).length;
  await until(() => jsonl(join(h.dir, "outbox.jsonl")).length > before, 4000, "the queued line");
  const cmd = jsonl(join(h.dir, "outbox.jsonl")).at(-1);
  answer(cmd);
  const status = await new Promise((r) => p.on("exit", r));
  return { status, stdout };
}

test("cli: waits for the result and says what is true", async () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS, version: "0.4.8" });
  const f = h.file("会议纪要 2026.md", "x".repeat(14_000));
  let r = await cliWith(h, ["send-file", B, f], (cmd) => appendFileSync(join(h.dir, "sent.jsonl"),
    JSON.stringify({ ref: cmd.ref, type: "send-file", delivery: "received", kept: "yes", via: "transfer", bytes: 14000, sha256: "ab".repeat(32) }) + "\n"));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^received: "会议纪要 2026\.md" \(14 KB\) -> Noor B+ \(a Beagle phone app, which keeps every file\), by direct transfer, every byte acknowledged/);
  r = await cliWith(h, ["send-file", B, f], (cmd) => appendFileSync(join(h.dir, "sent.jsonl"),
    JSON.stringify({ ref: cmd.ref, type: "send-file", delivery: "mail-server", via: "mail-server" }) + "\n"));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^left on the mail server: .* is offline; the file waits there .* \(not received yet\)/);
});

test("cli: still waiting after --wait -> says why; mesh status lists it", async () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS });
  const f = h.file("big.bin", "x".repeat(100));
  const r = await cliWith(h, ["send-file", B, f, "--wait", "1"], (cmd) => writeFileSync(join(h.dir, ".outbox.state.json"), JSON.stringify({ cursor: 1,
    queue: [{ line: 0, cmd, attempts: 1, lastError: "over the mail server's limit (100 bytes); kept until the friend is online for a direct transfer" }] })));
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^not sent yet after 1 s: "big\.bin" .* over the mail server's limit .* mesh status shows it/);
  const s = run(h.dir, ["status"]);
  assert.match(s.stdout, /files {4}1 waiting:\n {9}"big\.bin" \(100 bytes\) -> Noor: over the mail server's limit/);
});

test("cli: a dead letter is reported as not sent (exit 1)", async () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS });
  const r = await cliWith(h, ["send-file", B, h.file("x", "1")], (cmd) => appendFileSync(join(h.dir, "deadletter.jsonl"),
    JSON.stringify({ ref: cmd.ref, error: "file not found: /x" }) + "\n"));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^NOT sent: "x" \(1 bytes\) -> Noor B+: file not found/);
});

// ---- mesh send: the friend is checked before anything is written ------------------------------
test("cli: mesh send to a shortened or mistyped id -> refused at once (exit 1), closest friend named, nothing queued", () => {
  const h = cliHome();
  let r = run(h.dir, ["send", B.slice(0, 10), "hi"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not queued: "B{10}" is not a friend of this identity\. Did you mean Noor B{44}\?/);
  r = run(h.dir, ["send", B.slice(0, 40) + "CCCC", "hi"]);
  assert.equal(r.status, 1); assert.match(r.stderr, /Did you mean Noor/);
  r = run(h.dir, ["send", "Z".repeat(44), "hi"]);
  assert.equal(r.status, 1); assert.doesNotMatch(r.stderr, /Did you mean/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
  r = run(h.dir, ["send", "noor", "hi"]);
  assert.equal(r.status, 0); assert.match(r.stdout, /^queued -> Noor B{44}/);
  assert.equal(jsonl(join(h.dir, "outbox.jsonl"))[0].to, B);
});

test("cli: no friends at all -> refused; a friend that has not accepted -> refused", () => {
  const h = home();
  assert.match(run(h.dir, ["send", B, "hi"]).stderr, /has no friends yet/);
  writeFileSync(join(h.dir, "friends.json"), JSON.stringify([{ pubkey: B, userid: B, status: "requested" }]));
  assert.match(run(h.dir, ["send", B, "hi"]).stderr, /has not accepted the friend request yet/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
});

test("cli: mesh status shows today's dead letters in one line", () => {
  const h = cliHome();
  const now = new Date().toISOString();
  appendFileSync(join(h.dir, "deadletter.jsonl"), [{ ts: now, error: "Not a friend: abc" }, { ts: now, error: "Not a friend: def" }, { ts: now, error: "file not found: /x" },
    { ts: "2020-01-01T00:00:00Z", error: "Not a friend: old" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.match(run(h.dir, ["status"]).stdout, /\ndead {5}3 today, NOT sent: 2 Not a friend, 1 file not found \(deadletter\.jsonl\)/);
});

// ---- 73547c2 review fixes --------------------------------------------------------------------
test("receiver: the same file again after the copy window is not stored twice, but the inbox says so", () => {
  const h = home(), data = Buffer.from("weekly report v1");
  const p1 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "report.md", data, via: "transfer" });
  const kf = join(h.dir, ".files.kept.json");
  const kept = JSON.parse(readFileSync(kf, "utf8"));
  for (const k of Object.keys(kept)) kept[k].at -= 2 * 3600_000; // two hours ago: a new send, not a copy
  writeFileSync(kf, JSON.stringify(kept));
  const p2 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "report.md", data, via: "inline offline" });
  assert.equal(p2, p1);
  assert.equal(readdirSync(join(h.dir, "downloads")).length, 1);
  const inbox = jsonl(join(h.dir, "inbox.jsonl"));
  assert.equal(inbox.length, 2);
  assert.equal(inbox[1].from, B); assert.equal(inbox[1].file, p1);
  assert.match(inbox[1].text, /^\[file\] report\.md \(16 bytes\) sent again: the same file as .*report\.md$/);
  // ...and a copy of that second send within the hour is silent again
  saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "report.md", data, via: "transfer" });
  assert.equal(jsonl(join(h.dir, "inbox.jsonl")).length, 2);
});

test("receiver: a kept file the agent changed since is not a copy; the fresh one is kept", () => {
  const h = home(), data = Buffer.from("original text");
  const p1 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "a.txt", data, via: "transfer" });
  writeFileSync(p1, "the agent edited this"); // other size
  const p2 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "a.txt", data, via: "transfer" });
  assert.notEqual(p2, p1); assert.equal(sha(readFileSync(p2)), sha(data));
  writeFileSync(p2, "original texT"); // same size, other bytes
  const p3 = saveIncomingFile({ peer: rpeer, home: h.dir, from: B, name: "a.txt", data, via: "transfer" });
  assert.notEqual(p3, p2); assert.equal(sha(readFileSync(p3)), sha(data));
  assert.equal(jsonl(join(h.dir, "inbox.jsonl")).length, 3);
});

test("sender: a file that stays queued is sent from a 0600 copy in the mesh home; the agent's file may be deleted", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }], inline: async () => { throw new Error("failed status=413"); } });
  const src = h.file("scratch.bin", Buffer.alloc(70_000, 9));
  const want = sha(readFileSync(src));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: B, path: src, ref: "w1" });
  await until(() => h.state().queue[0]?.file?.waiting, 4000, "waiting copy");
  const w = h.state().queue[0].file.waiting;
  assert.equal(statSync(w).mode & 0o777, 0o600);
  assert.ok(w.startsWith(join(h.dir, "files-waiting")));
  rmSync(src); // the agent cleaned up its scratch folder
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 4000, "receipt");
  assert.equal(h.sent()[0].delivery, "delivered"); assert.equal(h.sent()[0].sha256, want);
  assert.equal(peer.calls.at(-1).bytes, 70_000);
  assert.deepEqual(readdirSync(join(h.dir, "files-waiting")), [], "the copy is gone once the job ends");
});

test("sender: no room for another waiting file -> given up now, with the reason", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }], inline: async () => { throw new Error("failed status=413"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, sendFile: { inlineAckMs: 50, waitingMaxBytes: 100_000 } }).start();
  h.put({ type: "send-file", to: B, path: h.file("a.bin", Buffer.alloc(60_000, 1)), ref: "c1" }, { type: "send-file", to: B, path: h.file("b.bin", Buffer.alloc(60_000, 2)), ref: "c2" });
  await until(() => h.dead().length === 1, 4000, "dead letter");
  assert.equal(h.dead()[0].ref, "c2");
  assert.match(h.dead()[0].error, /over the mail server's limit .*cannot wait: the files already waiting take 0\.1 MB of 0\.1 MB/);
  assert.equal(readdirSync(join(h.dir, "files-waiting")).length, 1);
});

test("sender: a result after the command stopped waiting goes into the agent's own inbox", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, name: "Noor", status: "offline", protoVersion: 2 }], inline: async () => { throw new Error("failed status=413"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  // wait -5: "the command stopped waiting" at once, so the test needs no 25 s
  h.put({ type: "send-file", to: B, path: h.file("late.md", "x"), ref: "l1", wait: -5 }, { type: "send-file", to: B, path: join(h.dir, "gone.md"), ref: "l2", wait: -5 },
    { type: "send-file", to: B, path: h.file("quick.md", "y"), ref: "l3" });
  await until(() => h.dead().length === 1);
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 2, 4000, "both receipts");
  const notes = jsonl(join(h.dir, "inbox.jsonl"));
  assert.equal(notes.length, 2, "nothing for a file whose command was still waiting");
  assert.ok(notes.every((n) => n.from === "mesh" && n.via === "local"));
  assert.ok(notes.some((n) => /^\[mesh\] NOT sent: "gone\.md" -> Noor B{44}: file not found: .* \(1 min after mesh send-file; a note from your own mesh daemon/.test(n.text)));
  assert.ok(notes.some((n) => /^\[mesh\] delivered \(kept: unconfirmed\): "late\.md" -> Noor B{44}; their program confirmed every byte \(direct transfer\)\. Saved for certain only if .* ask them to confirm/.test(n.text)));
});

test("a file past the message cap whose transfer died with the friend 'online': never inline, kept for a transfer", async () => {
  const h = home(), peer = fakePeer({ transfer: () => "timeout" });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: B, path: h.file("huge.bin", Buffer.alloc(Math.ceil(MAIL_HARD_MAX * 3 / 4) + 10, 3)), ref: "h1" });
  await until(() => h.state().queue[0]?.lastError, 4000);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["transfer"]);
  assert.match(h.state().queue[0].lastError, /kept until the friend is online/);
});

test("cli: mesh status says a running attempt is sending now", () => {
  const h = cliHome();
  writeFileSync(join(h.dir, ".outbox.state.json"), JSON.stringify({ cursor: 1, queue: [{ line: 0, attempts: 1, runningSince: Date.now() - 3000, file: { tried: ["transfer"] },
    cmd: { type: "send-file", to: B, path: h.file("x.bin", "12345"), name: "x.bin" } }] }));
  assert.match(run(h.dir, ["status"]).stdout, /"x\.bin" \(5 bytes\) -> Noor: sending now \(direct transfer; attempt 1, 3 s\)/);
});

test("an offline friend's file whose mail-server post keeps failing goes the moment the friend is online", async () => {
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, status: "offline", protoVersion: 2 }], inline: async () => { throw new Error("fetch failed"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: B, path: h.file("n.bin", "net"), ref: "n1" });
  await until(() => h.state().queue[0]?.lastError, 4000);
  assert.match(h.state().queue[0].lastError, /^the mail server did not take it: fetch failed \(the upload broke off or the server did not answer\); trying again/);
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 4000, "receipt");
  assert.equal(h.sent()[0].via, "transfer");
});

test("cli: delivered to an agent -> 'kept UNCONFIRMED', exit 3; --json has separate delivery and kept fields", async () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS });
  const done = (cmd) => appendFileSync(join(h.dir, "sent.jsonl"),
    JSON.stringify({ ref: cmd.ref, type: "send-file", delivery: "delivered", kept: "unconfirmed", via: "transfer", sha256: "cd".repeat(32) }) + "\n");
  const r = await cliWith(h, ["send-file", B, h.file("d.md", "d")], done);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /^delivered, kept UNCONFIRMED: "d\.md" .* by direct transfer, every byte acknowledged\. Their program confirmed every byte; it is saved for certain only if it runs agent-mesh 0\.4\.5 or later, or a current agentnet \/ beagle .* Ask them to confirm/);
  assert.doesNotMatch(r.stdout, /^received/);
  const j = await cliWith(h, ["send-file", B, h.file("e.md", "e"), "--json"], done);
  assert.equal(j.status, 3);
  const o = JSON.parse(j.stdout);
  assert.equal(o.delivery, "delivered"); assert.equal(o.kept, "unconfirmed"); assert.equal(o.via, "transfer"); assert.equal(o.name, "e.md");
});

test("status: today's files keep received and delivered apart", () => {
  const now = Date.now(), ts = new Date(now - 60_000).toISOString();
  const lines = [["received"], ["delivered"], ["delivered"], ["mail-server"]].map(([d]) => JSON.stringify({ ts, type: "send-file", delivery: d })).join("\n");
  assert.equal(fileSummary(lines, now), "1 received (phone app, kept), 2 DELIVERED, kept unconfirmed (agents: ask them), 1 on the mail server (24 h)");
  assert.equal(fileSummary(JSON.stringify({ ts, type: "send", delivery: "acked" }), now), "");
});

// 0.4.8 went to npm without files-send.mjs (not in package.json "files"): `mesh` could not
// start. Every local module a packaged file imports must itself be packaged.
test("package: every local module that a packaged file imports is in package.json files", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const files = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).files;
  const missing = [];
  for (const f of files.filter((f) => f.endsWith(".mjs") || f === "mesh")) {
    const src = readFileSync(join(root, f), "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\(\s*)["'](\.\/[^"']+)["']/g)) {
      const dep = join(dirname(f), m[1]).replace(/^\.\//, "");
      if (!files.includes(dep)) missing.push(`${f} imports ${dep}`);
    }
  }
  assert.deepEqual(missing, []);
});

// ---- 0.4.11 -----------------------------------------------------------------------------------

const bigForInline = () => Buffer.alloc(Math.ceil(MAIL_HARD_MAX * 3 / 4) + 10, 3); // past every message: transfer only

test("the friend's program refuses the transfer while online (KILL): one more try, then not sent, not 72 h of offers", async () => {
  const h = home(), peer = fakePeer({ transfer: () => "kill" });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 50, retryMaxMs: 50 }).start();
  h.put({ type: "send-file", to: B, path: h.file("refused.bin", bigForInline()), ref: "k1" });
  await until(() => h.dead().length === 1, 4000, "dead letter");
  assert.match(h.dead()[0].error, /^the friend's program refused it \(twice, while the friend was online\)/);
  assert.equal(peer.calls.filter((c) => c.fn === "transfer").length, 2);
  assert.equal(peer.calls.filter((c) => c.fn === "inline").length, 0, "nothing past the message cap goes inline");
  await sleep(200);
  assert.equal(peer.calls.length, 2, "no third offer");
});

test("a lost connection is not a refusal: the job keeps its retries", async () => {
  const h = home(), peer = fakePeer({ transfer: () => "peer-offline" });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 50, retryMaxMs: 50 }).start();
  h.put({ type: "send-file", to: B, path: h.file("lost.bin", bigForInline()), ref: "k2" });
  await until(() => peer.calls.filter((c) => c.fn === "transfer").length >= 3, 4000, "three offers");
  assert.equal(h.dead().length, 0);
});

test("a friend that names itself agent-mesh >= 0.4.5 is a program that saves files; still 'kept unconfirmed'", async () => {
  assert.equal(savesFiles({ appVersion: "agent-mesh-0.4.11" }), "agent-mesh-0.4.11");
  assert.equal(savesFiles({ appVersion: "agent-mesh-0.4.5" }), "agent-mesh-0.4.5");
  assert.equal(savesFiles({ appVersion: "agent-mesh-1.0.0" }), "agent-mesh-1.0.0");
  for (const v of ["agent-mesh-0.4.4", "agent-mesh-0.3.9", "peer-0.1.197", "lan-0.1.339", "", undefined]) assert.equal(savesFiles({ appVersion: v }), null, String(v));
  const h = home(), peer = fakePeer({ friends: [{ pubkey: B, userid: B, status: "online", protoVersion: 2, platform: "darwin", appVersion: "agent-mesh-0.4.11" }] });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: B, path: h.file("s.md", "s"), ref: "s1" });
  await until(() => h.sent().length === 1);
  const r = h.sent()[0];
  assert.deepEqual([r.delivery, r.kept, r.saves, r.program], ["delivered", "unconfirmed", "yes", "agent-mesh-0.4.11"]);
});

test("the daemon names itself in appVersion; hosted sessions keep the SDK default", () => {
  const node = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  assert.match(node, /appVersion: `agent-mesh-\$\{MESH_VERSION\}`/);
  const mem = readFileSync(new URL("../memnode.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mem, /appVersion/);
});

test("cli: delivered to a program that saves files says so, and kept stays unconfirmed (exit 3)", async () => {
  const h = cliHome({ commands: OUTBOX_COMMANDS });
  const r = await cliWith(h, ["send-file", B, h.file("p.md", "p"), "--json"], (cmd) => appendFileSync(join(h.dir, "sent.jsonl"),
    JSON.stringify({ ref: cmd.ref, type: "send-file", delivery: "delivered", kept: "unconfirmed", saves: "yes", program: "agent-mesh-0.4.11", via: "transfer" }) + "\n"));
  assert.equal(r.status, 3);
  const o = JSON.parse(r.stdout);
  assert.deepEqual([o.delivery, o.kept, o.saves, o.program], ["delivered", "unconfirmed", "yes", "agent-mesh-0.4.11"]);
  const t = await cliWith(h, ["send-file", B, h.file("q.md", "q")], (cmd) => appendFileSync(join(h.dir, "sent.jsonl"),
    JSON.stringify({ ref: cmd.ref, type: "send-file", delivery: "delivered", kept: "unconfirmed", saves: "yes", program: "agent-mesh-0.4.11", via: "transfer" }) + "\n"));
  assert.match(t.stdout, /^delivered, kept UNCONFIRMED: "q\.md" .*Their program \(agent-mesh-0\.4\.11\) saves the files it receives; kept is confirmed only when they confirm/);
});

// ---- the old "file" / "inline-file" outbox lines (0.4.11: run as send-file) ------------------

test("old file / inline-file lines run as send-file: the true outcome and a note, never 'file-offered'", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, userid: B, name: "Ada", status: "online", protoVersion: 2 }, { pubkey: N, userid: N, status: "online", platform: "ios" }] });
  const f = h.file("report.txt", "hello file"), v = h.file("note.m4a", "voice");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  // Exactly the shapes agents still write by hand.
  h.put({ type: "file", to: B, path: f }, { type: "file", to: B, path: f, name: "renamed.txt" },
    { type: "inline-file", to: N, path: v, name: "memo.m4a", fileType: "audio" });
  await until(() => h.sent().length === 3, 4000, "3 receipts");
  const sent = h.sent().sort((a, b) => a.line - b.line);
  assert.deepEqual(sent.map((r) => [r.type, r.as, r.delivery]),
    [["send-file", "file", "delivered"], ["send-file", "file", "delivered"], ["send-file", "inline-file", "received"]]);
  assert.ok(!sent.some((r) => /offered/.test(r.delivery)));
  assert.deepEqual(peer.calls.filter((c) => c.fn === "transfer").map((c) => c.name), ["report.txt", "renamed.txt"]);
  // Nobody waits on a command for a hand-written line, so every outcome is told in the inbox.
  const notes = jsonl(join(h.dir, "inbox.jsonl"));
  assert.equal(notes.length, 3);
  assert.ok(notes.some((n) => /^\[mesh\] delivered \(kept: unconfirmed\): "renamed\.txt" -> Ada B{44}.*after your outbox "file" line; a note from your own mesh daemon/.test(n.text)));
  assert.ok(notes.some((n) => /^\[mesh\] received: "memo\.m4a" -> N{44}.*after your outbox "inline-file" line/.test(n.text)));
});

test("old file line, the receiver never answers the offer: the agent is told it has not gone, and again when it ends", async () => {
  const h = home();
  const peer = fakePeer({ transfer: () => "no-response", inline: async () => { throw new Error("failed status=413"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 50, retryMaxMs: 50, giveUpMs: 600 }).start();
  h.put({ type: "file", to: B, path: h.file("video.mp4", bigForInline()) });
  const notes = () => jsonl(join(h.dir, "inbox.jsonl"));
  await until(() => notes().length >= 1, 4000, "the first note");
  assert.match(notes()[0].text, /^\[mesh\] not sent yet: "video\.mp4" -> B{44}: .*still trying \(for up to 0 h\), and another note when it ends .*your outbox "file" line/);
  assert.equal(h.sent().length, 0, "no receipt that says it went");
  await until(() => h.dead().length === 1, 4000, "dead letter");
  assert.match(h.dead()[0].error, /^gave up after \d+ attempts/);
  await until(() => notes().length === 2, 2000, "the closing note");
  assert.match(notes()[1].text, /^\[mesh\] NOT sent: "video\.mp4" -> B{44}: gave up after/);
  assert.equal(h.sent().length, 0);
});

test("old file lines that cannot work: a dead letter at once, with the reason, and a note", async () => {
  const h = home(), peer = fakePeer();
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  const X = "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"; // not a friend
  h.put({ type: "file", to: B, path: join(h.dir, "nope.bin") }, { type: "file", to: B, path: h.dir }, { type: "file", to: B },
    { type: "inline-file", to: X, path: h.file("a.txt", "a") });
  await until(() => h.dead().length === 4);
  await sleep(200);
  assert.equal(peer.calls.length, 0);
  assert.deepEqual(h.dead().sort((a, b) => a.line - b.line).map((d) => d.error.split(":")[0]), ["file not found", "not a file", "send-file has no path", "Not a friend"]);
  assert.equal(jsonl(join(h.dir, "inbox.jsonl")).filter((n) => /^\[mesh\] NOT sent: /.test(n.text)).length, 4);
});

// feedback#362: an ~8 MB file to a phone. The mail server refused it (413) while the phone was
// offline; when the phone came online the job was woken and failed 30 ms later with "over the
// mail server's limit", because that refusal also held back the live message. Made-up IDs only.
const PHONE = (status) => [{ pubkey: N, userid: N, status, platform: "ios", appVersion: "beagle-1.8.66" }];
const refused = () => { throw new Error("express POST lens.beagle.chat:443 failed status=413"); };

test("#362 phone offline, mail server 413; the phone comes online: sent live, once", async () => {
  const h = home();
  const peer = fakePeer({ friends: PHONE("offline"), phoneInline: async () => (peer.fr[0].status === "online" ? { delivery: "acked" } : refused()) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  h.put({ type: "send-file", to: N, path: h.file("video.mp4", Buffer.alloc(3_000_000, 1)), ref: "p1" });
  await until(() => h.state().queue[0]?.lastError, 4000, "first attempt");
  const job = h.state().queue[0];
  assert.match(job.lastError, /over the mail server's limit .*kept until the friend is online, then sent live/);
  assert.equal(job.file.overLimit, true);
  assert.equal(job.waitOnline, true);
  await sleep(200);
  assert.equal(peer.calls.length, 1, "no second upload while the phone is offline");
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 4000, "receipt after the phone came online");
  assert.equal(h.sent()[0].via, "live"); assert.equal(h.sent()[0].delivery, "received");
  await sleep(200);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["native-inline", "native-inline"], "one upload refused, one live send: nothing more");
});

test("#362 a job queued by the old daemon (flag set, woken and refused while online) goes out after the update", async () => {
  const h = home();
  const peer = fakePeer({ friends: PHONE("offline"), phoneInline: async () => (peer.fr[0].status === "online" ? { delivery: "acked" } : refused()) });
  const ob = createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 });
  ob.start();
  h.put({ type: "send-file", to: N, path: h.file("old.mp4", Buffer.alloc(3_000_000, 2)), ref: "p2" });
  await until(() => h.state().queue[0]?.lastError, 4000, "first attempt");
  ob.stop();
  // What 0.4.12 left at 03:58: the wake attempt ran with the phone online and failed on the flag.
  const st = h.state();
  // Its back-off (at most 5 min) has run out by the time the new daemon reads it.
  Object.assign(st.queue[0], { friendWasOnline: true, waitOnline: true, nextAt: Date.now() - 1,
    lastError: "over the mail server's limit (3000000 bytes); kept until the friend is online for a direct transfer" });
  assert.equal(st.queue[0].file.overLimit, true);
  writeFileSync(join(h.dir, ".outbox.state.json"), JSON.stringify(st));
  peer.fr[0].status = "online";
  // The new daemon starts: the phone is online, so the next try is live.
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000, retryMaxMs: 60_000 }).start();
  await until(() => h.sent().length === 1, 4000, "sent after the update");
  assert.equal(h.sent()[0].via, "live");
});

test("#362 phone 'online' but no live session: the mail server refuses the fallback -> waits for the next time online, no loop of uploads", async () => {
  const h = home();
  let liveSession = false;
  const peer = fakePeer({ friends: PHONE("online"), phoneInline: async () => (liveSession ? { delivery: "acked" } : refused()) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 30, retryMaxMs: 30 }).start();
  h.put({ type: "send-file", to: N, path: h.file("clip.mp4", Buffer.alloc(3_000_000, 3)), ref: "p3" });
  await until(() => h.state().queue[0]?.lastError, 4000, "first attempt");
  const job = h.state().queue[0];
  assert.match(job.lastError, /looked online, but the live send did not get through and the mail server refused it .*kept until the friend is next online/);
  assert.equal(job.waitNextOnline, true);
  await sleep(300);
  assert.equal(peer.calls.length, 1, "no new upload while the phone stays 'online'");
  assert.match(run(h.dir, ["status"]).stdout, /kept until the friend is next online/);
  peer.fr[0].status = "offline";
  await sleep(150);
  assert.equal(peer.calls.length, 1, "nor while it is offline");
  liveSession = true; peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 4000, "sent when the phone is back");
  assert.equal(h.sent()[0].via, "live");
  assert.equal(peer.calls.length, 2);
  assert.equal(h.dead().length, 0);
});

test("#362 phone online, the live send breaks off (no 413): stays queued and is tried again, never a dead letter", async () => {
  const h = home();
  let n = 0;
  const peer = fakePeer({ friends: PHONE("online"), phoneInline: async () => { if (n++ === 0) throw new Error("fetch failed"); return { delivery: "acked" }; } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("b.mp4", Buffer.alloc(100_000, 4)), ref: "p4" });
  await until(() => h.sent().length === 1, 4000, "sent on the next try");
  assert.equal(peer.calls.length, 2);
  assert.equal(h.dead().length, 0);
});

test("second encoding alone can push a phone message over the bulk limit", async () => {
  const data = Buffer.alloc(9_500_000);
  const envelope = inlineEnvelope("large.bin", data);
  assert.ok(Buffer.byteLength(envelope) < MAIL_HARD_MAX);
  assert.ok(wrappedInlineBytes(envelope, "x".repeat(32)) > 16 * 1024 * 1024);
  const h = home(), peer = fakePeer({ friends: PHONE("online") });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("large.bin", data) });
  await until(() => h.sent().length === 1, 6000);
  assert.deepEqual(peer.calls.map(c => c.fn), ["transfer"]);
});

test("large phone file: an offer answered by a new app completes", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("online") });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("large.bin", Buffer.alloc(12_000_000)), ref: "large" });
  await until(() => h.sent().length === 1, 6000);
  assert.equal(h.sent()[0].via, "transfer");
  assert.deepEqual(peer.calls.map(c => c.fn), ["transfer"]);
});

test("large phone file: unanswered offer waits for the next online event", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("online"), transfer: () => "no-response" });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("large.bin", Buffer.alloc(12_000_000)) });
  await until(() => h.state().queue[0]?.lastError, 6000);
  assert.match(h.state().queue[0].lastError, /phone did not answer the file offer; not sent yet/);
  assert.equal(h.state().queue[0].waitNextOnline, true);
  await sleep(600);
  assert.deepEqual(peer.calls.map(c => c.fn), ["transfer"]);
});

test("large offline phone waits without an upload, then gets a transfer", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("offline") });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("large.bin", Buffer.alloc(12_000_000)) });
  await until(() => h.state().queue[0]?.lastError, 6000);
  assert.match(h.state().queue[0].lastError, /too large for one message/);
  assert.equal(peer.calls.length, 0);
  peer.fr[0].status = "online";
  await until(() => h.sent().length === 1, 6000);
  assert.equal(h.sent()[0].via, "transfer");
});

test("file above the file limit fails once without sending", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("online") });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("huge.bin", Buffer.alloc(50 * 1024 * 1024 + 1)) });
  await until(() => h.dead().length === 1, 6000);
  assert.match(h.dead()[0].error, /file too large/);
  assert.equal(peer.calls.length, 0);
});

test("second encoding is counted in UTF-8 bytes", () => {
  const envelope = inlineEnvelope('文".txt', Buffer.alloc(100));
  const id = "fixed-id";
  const actual = "\x1eDNPACK1:" + Buffer.from(JSON.stringify({ t: "msg", id, text: envelope })).toString("base64url");
  assert.equal(wrappedInlineBytes(envelope, id), Buffer.byteLength(actual));
});

test("#362 while a long live send runs, mesh status says what is going on (saved during the send)", async () => {
  const h = cliHome();
  writeFileSync(join(h.dir, "friends.json"), JSON.stringify([{ pubkey: N, userid: N, name: "Pat", status: "online" }]));
  let finish;
  const peer = fakePeer({ friends: PHONE("online"), phoneInline: () => new Promise((r) => { finish = () => r({ delivery: "acked" }); }) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("v.mp4", Buffer.alloc(3_000_000, 6)), ref: "p6" });
  await until(() => finish, 4000, "live send started");
  await until(() => h.state().queue[0]?.file?.now?.way === "live", 2000, "progress saved");
  assert.match(run(h.dir, ["status"]).stdout, /"v\.mp4" \(2\.9 MB\) -> Pat: sending now \(live message, 3\.8 MB; waiting for the friend's phone to confirm it; attempt 1, \d+ s\)/);
  finish();
  await until(() => h.sent().length === 1, 4000, "receipt");
  assert.equal(h.sent()[0].via, "live");
});

// Closed lab, 2026-12-27: a phone app took 4 MB live every time; 7 MB and more mostly not, and the
// sender was left with "accepted". A larger file still goes, and the sender is told so plainly.
test("a file over the 4 MB a phone is proven to take live: still sent, with a plain note in status and the receipt", async () => {
  const h = cliHome();
  writeFileSync(join(h.dir, "friends.json"), JSON.stringify([{ pubkey: N, userid: N, name: "Pat", status: "online" }]));
  let finish;
  const peer = fakePeer({ friends: PHONE("online"), transfer: () => "no-response", phoneInline: () => new Promise((r) => { finish = () => r({ delivery: "accepted" }); }) });
  const logs = [];
  createOutbox({ peer, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("big.mp4", Buffer.alloc(PHONE_LIVE_PROVEN + 2_000_000, 7)), ref: "p7" });
  await until(() => finish, 4000, "live send started");
  await until(() => h.state().queue[0]?.file?.now?.way === "live", 2000, "progress saved");
  assert.match(run(h.dir, ["status"]).stdout, /sending now \(live message, .*\)\. 5\.7 MB is more than the 4 MB a phone app has been seen to take live; a larger file often does not arrive/);
  assert.ok(logs.some(s => s.includes("a larger file often does not arrive")));
  finish();
  await until(() => h.sent().length === 1, 4000, "receipt");
  assert.equal(h.sent()[0].delivery, "unconfirmed");
  assert.match(h.sent()[0].note, /^5\.7 MB is more than the 4 MB .*If they do not confirm it, tell them, and send a smaller version \(compressed\)$/);
  assert.equal(h.dead().length, 0, "not refused");
  assert.deepEqual(peer.calls.map(c => c.fn), ["transfer", "native-inline"]);
});

test("a file of 4 MB or less to a phone carries no size note", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("online") });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("ok.mp4", Buffer.alloc(PHONE_LIVE_PROVEN, 8)), ref: "p8" });
  await until(() => h.sent().length === 1, 4000, "receipt");
  assert.equal(h.sent()[0].delivery, "received");
  assert.equal(h.sent()[0].note, undefined);
  assert.deepEqual(peer.calls.map(c => c.fn), ["native-inline"]);
});

test("phone message-sized file: accepted offer sends only a transfer", async () => {
  const h = cliHome(), peer = fakePeer({ friends: PHONE("online") }), logs = [];
  peer.sendFile = (to, data, o) => { peer.calls.push({ fn: "transfer" }); return o.fileId; };
  createOutbox({ peer, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("offer.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
  await until(() => h.state().queue[0]?.file?.now?.way === "transfer", 6000);
  assert.doesNotMatch(run(h.dir, ["status"]).stdout, /a larger file often does not arrive/);
  assert.equal(h.state().queue[0].file.phoneNote, undefined);
  assert.ok(logs.every(s => !s.includes("a larger file often does not arrive")));
  // Restart with a fresh peer to exercise the saved, in-flight transfer.
  live.at(-1).stop();
  const resumed = fakePeer({ friends: PHONE("online") });
  createOutbox({ peer: resumed, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast }).start();
  await until(() => h.sent().length === 1, 6000);
  assert.equal(h.sent()[0].via, "transfer");
  assert.equal(h.sent()[0].note, undefined);
  assert.ok(logs.every(s => !s.includes("a larger file often does not arrive")));
  assert.deepEqual(resumed.calls.map(c => c.fn), ["transfer"]);
});

test("restarted inline phone send keeps the warning after another unanswered offer", async () => {
  const h = cliHome(), logs = [];
  let started = false;
  const first = fakePeer({ friends: PHONE("online"), transfer: () => "no-response", phoneInline: () => { started = true; return new Promise(() => {}); } });
  const ob = createOutbox({ peer: first, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast });
  ob.start();
  h.put({ type: "send-file", to: N, path: h.file("restart.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
  await until(() => started && h.state().queue[0]?.file?.now?.way === "live", 6000);
  assert.match(run(h.dir, ["status"]).stdout, /a larger file often does not arrive/);
  ob.stop();
  let finish;
  const second = fakePeer({ friends: PHONE("online"), transfer: () => "no-response", phoneInline: () => new Promise(r => { finish = () => r({ delivery: "accepted" }); }) });
  createOutbox({ peer: second, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast }).start();
  await until(() => finish && h.state().queue[0]?.file?.now?.way === "live", 6000);
  assert.match(run(h.dir, ["status"]).stdout, /a larger file often does not arrive/);
  finish();
  await until(() => h.sent().length === 1, 6000);
  assert.match(h.sent()[0].note, /a larger file often does not arrive/);
  assert.ok(logs.some(s => s.includes("a larger file often does not arrive")));
  assert.deepEqual(second.calls.map(c => c.fn), ["transfer", "native-inline"]);
});

for (const reason of ["kill", "peer-offline"]) {
  test(`phone message-sized file: ${reason} never sends an inline copy`, async () => {
    const h = home(), peer = fakePeer({ friends: PHONE("online"), transfer: () => reason });
    createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 60_000 }).start();
    h.put({ type: "send-file", to: N, path: h.file("offer.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
    await until(() => h.state().queue[0]?.lastError, 6000);
    peer.fr[0].status = "offline";
    await sleep(250);
    assert.deepEqual(peer.calls.map(c => c.fn), ["transfer"]);
    assert.equal(h.state().queue[0].file.transferOnly, true);
  });
}

test("phone message-sized file: offline still uses the mail server", async () => {
  const h = home(), peer = fakePeer({ friends: PHONE("offline"), phoneInline: async () => ({ delivery: "offline" }) });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("offline.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
  await until(() => h.sent().length === 1, 6000);
  assert.equal(h.sent()[0].via, "mail-server");
  assert.deepEqual(peer.calls.map(c => c.fn), ["native-inline"]);
});

test("an interrupted phone transfer followed by no answer never sends a message", async () => {
  const h = home(); let offers = 0;
  const peer = fakePeer({ friends: PHONE("online"), transfer: () => offers++ ? "no-response" : "peer-offline" });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast, retryBaseMs: 100, retryMaxMs: 100 }).start();
  h.put({ type: "send-file", to: N, path: h.file("retry.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
  await until(() => offers >= 2 && h.state().queue[0]?.lastError, 6000);
  assert.ok(peer.calls.every(c => c.fn === "transfer"));
  assert.equal(h.state().queue[0].file.transferOnly, true);
});

// Optional transport integration using only a local fake, never a live daemon.
test("loopback fake phone answers a message-sized file offer", { skip: process.env.MESH_TEST_PORT !== "1" }, async t => {
  const server = createServer(socket => {
    socket.once("data", chunk => { assert.equal(chunk.toString(), "offer"); socket.end("accepted"); });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => server.close());
  const h = home(), peer = fakePeer({ friends: PHONE("online") }), logs = [];
  let complete;
  peer.onFileComplete = cb => { complete = cb; };
  peer.sendFile = (to, data, opts) => {
    const socket = connect(server.address().port, "127.0.0.1", () => socket.write("offer"));
    socket.once("data", chunk => { if (chunk.toString() === "accepted") complete({ friendId: to, fileId: opts.fileId, sending: true }); });
    return opts.fileId;
  };
  createOutbox({ peer, home: h.dir, hasExpress: true, log: s => logs.push(s), ...fast }).start();
  h.put({ type: "send-file", to: N, path: h.file("large.bin", Buffer.alloc(PHONE_LIVE_PROVEN + 1)) });
  await until(() => h.sent().length === 1, 6000);
  assert.equal(h.sent()[0].via, "transfer");
  assert.equal(h.sent()[0].note, undefined);
  assert.ok(logs.every(s => !s.includes("a larger file often does not arrive")));
});
