// The features ported from the hand-kept skill peerd (commands.mjs): notify, file,
// inline-file and diag outbox commands, received files, and the canary. No network.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOutbox as create } from "../outbox.mjs";
import { attachFileReceive, FILE_MAX, handleCanary, inlineFileText, safeFileName, saveIncomingFile } from "../commands.mjs";

const live = [];
const createOutbox = (o) => { const ob = create(o); live.push(ob); return ob; };
const homes = [];
afterEach(() => {
  for (const ob of live.splice(0)) ob.stop();
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 4000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}
const jsonl = (file) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
function home() {
  const dir = mkdtempSync(join(tmpdir(), "mesh-cmds-"));
  homes.push(dir);
  const put = (...cmds) => { for (const c of cmds) appendFileSync(join(dir, "outbox.jsonl"), (typeof c === "string" ? c : JSON.stringify(c)) + "\n"); };
  return { dir, put, sent: () => jsonl(join(dir, "sent.jsonl")), dead: () => jsonl(join(dir, "deadletter.jsonl")), inbox: () => jsonl(join(dir, "inbox.jsonl")) };
}
const B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const N = "NNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN"; // a Beagle phone app (native)
const X = "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"; // not a friend
const fast = { tickMs: 20, retryBaseMs: 100, retryMaxMs: 400, ackTimeoutMs: 300, ackRetryMs: 100 };

// A peer double with the file, push and diag calls the hand copy used.
function fakePeer(impl = {}) {
  const calls = [];
  const handlers = {};
  const friends = impl.friends ?? [
    { pubkey: B, userid: B, status: "online", protoVersion: 2 },
    { pubkey: N, userid: N, status: "online" },
  ];
  return {
    calls, handlers,
    friends: () => friends.map((f) => ({ ...f })),
    userid: () => "SELF",
    sendText: async (to, text) => { calls.push({ fn: "sendText", to, text }); return { delivery: "acked" }; },
    sendTextUntilAck: async (to, text, o) => { calls.push({ fn: "untilAck", to, text }); if (impl.untilAck) return impl.untilAck(); return { deliveryId: o?.deliveryId }; },
    sendTextViaExpress: async (to, text) => { calls.push({ fn: "express", to, text }); if (impl.express) return impl.express(); return { delivery: "offline" }; },
    isNativeFriend: (id) => id === N,
    sendInlineFile: async (to, o) => { calls.push({ fn: "inline", to, name: o.name, fileType: o.fileType, bytes: Buffer.from(o.data).toString() }); return { delivery: "acked" }; },
    sendFile: (to, data, o) => { calls.push({ fn: "file", to, name: o.name, bytes: Buffer.from(data).toString() }); return "f00d"; },
    acceptFile: (id, n) => calls.push({ fn: "acceptFile", id, n }),
    cancelFile: (id, n, sending) => calls.push({ fn: "cancelFile", id, n, sending }),
    dhtHealth: () => ({ nodes: 7 }),
    expressHealth: () => [{ node: "lens", fails: 0, lastOkMs: 1 }],
    sessionStatus: (id) => ({ established: id === B }),
    expressPushGateway: () => impl.gateway === null ? undefined : {
      send: async (action, fields) => { calls.push({ fn: "push", action, fields: Object.fromEntries(fields) }); return impl.push ? impl.push() : { answered: true, ok: true, status: 200, code: "0", body: { data: { delivered: 1, failed: 0 } } }; },
    },
    onInlineFile: (cb) => { handlers.inline = cb; },
    onFile: (cb) => { handlers.offer = cb; },
    onFileComplete: (cb) => { handlers.complete = cb; },
  };
}

// ---- notify -----------------------------------------------------------------------------

test("notify: one push through the gateway, recorded as sent", async () => {
  const h = home(); const peer = fakePeer();
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "notify", to: B, text: "lens is down" });
  await until(() => h.sent().length === 1, 4000, "receipt");
  const push = peer.calls.filter((c) => c.fn === "push");
  assert.equal(push.length, 1);
  assert.equal(push[0].action, "notification");
  assert.deepEqual(push[0].fields, { env: "prod", account: B, payload: "lens is down", appName: "Beagle", sender: "SELF" });
  assert.equal(h.sent()[0].delivery, "notified");
});

test("notify: a failed push is never retried (one attempt), it goes to deadletter.jsonl", async () => {
  const h = home(); const peer = fakePeer({ push: async () => { throw new Error("ECONNRESET"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "notify", to: B, text: "x" });
  await until(() => h.dead().length === 1, 4000, "deadletter");
  await sleep(500); // several retry periods
  assert.equal(peer.calls.filter((c) => c.fn === "push").length, 1);
  assert.match(h.dead()[0].error, /one attempt only/);
  assert.equal(h.sent().length, 0);
});

test("notify: not held behind a text to the same friend that is backing off", async () => {
  const h = home();
  const peer = fakePeer({ friends: [{ pubkey: B, userid: B, status: "offline", protoVersion: 2 }], express: async () => { throw new Error("express 502"); } });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send", to: B, text: "stuck" }, { type: "notify", to: B, text: "banner" });
  await until(() => h.sent().some((r) => r.type === "notify"), 4000, "notify receipt");
  assert.equal(h.sent().filter((r) => r.type === "send").length, 0); // the text is still retrying
});

test("notify: no push gateway -> deadletter at once", async () => {
  const h = home(); const peer = fakePeer({ gateway: null });
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "notify", to: B, text: "x" });
  await until(() => h.dead().length === 1);
  assert.match(h.dead()[0].error, /no push gateway/);
});

// ---- file / inline-file -----------------------------------------------------------------

test("file and inline-file: the hand copy's command lines are sent as they are", async () => {
  const h = home(); const peer = fakePeer();
  const f = join(h.dir, "report.txt"); writeFileSync(f, "hello file");
  const v = join(h.dir, "note.m4a"); writeFileSync(v, "voice");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  // Exactly the shapes in mac-dev's outbox.jsonl (the 18 file lines).
  h.put(
    `{"type":"file","to":"${B}","path":"${f}"}`,
    `{"type":"file","to":"${B}","path":"${f}","name":"renamed.txt"}`,
    `{"type":"inline-file","to":"${B}","path":"${v}","name":"memo.m4a"}`,
    `{"type":"file","to":"${N}","path":"${v}"}`, // a phone app sees only inline files
  );
  await until(() => h.sent().length === 4, 4000, "4 receipts");
  // Different recipients run in parallel; lines to one recipient keep their order.
  const calls = peer.calls.filter((c) => c.fn === "file" || c.fn === "inline");
  assert.deepEqual(calls.map((c) => [c.fn, c.to, c.name, c.bytes, c.fileType]).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)), [
    ["file", B, "report.txt", "hello file", undefined],
    ["file", B, "renamed.txt", "hello file", undefined],
    ["inline", B, "memo.m4a", "voice", "audio"],
    ["inline", N, "note.m4a", "voice", "audio"],
  ]);
  assert.deepEqual(h.sent().sort((a, b) => a.line - b.line).map((r) => r.delivery), ["file-offered", "file-offered", "inline-acked", "inline-acked"]);
});

test("file: a missing path, a folder or a non-friend goes to deadletter once, not retried", async () => {
  const h = home(); const peer = fakePeer();
  const f = join(h.dir, "a.txt"); writeFileSync(f, "a");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "file", to: B, path: join(h.dir, "nope.bin") }, { type: "file", to: B, path: h.dir }, { type: "file", to: X, path: f }, { type: "file", to: B });
  await until(() => h.dead().length === 4);
  await sleep(300);
  assert.equal(peer.calls.filter((c) => c.fn === "file" || c.fn === "inline").length, 0);
  assert.deepEqual(h.dead().sort((a, b) => a.line - b.line).map((d) => d.error.split(":")[0]), ["file not found", "not a file", "Not a friend", "file command has no path"]);
});

test("file: on a `mesh start --via` connection (no file calls) it is refused, not retried", async () => {
  const h = home(); const f = join(h.dir, "a.txt"); writeFileSync(f, "a");
  const p = fakePeer(); delete p.sendFile; delete p.sendInlineFile; delete p.sessionStatus;
  createOutbox({ peer: p, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "file", to: B, path: f }, { type: "diag", to: B });
  await until(() => h.dead().length === 2);
  const dead = h.dead().sort((a, b) => a.line - b.line);
  assert.match(dead[0].error, /cannot be sent on this connection/);
  assert.match(dead[1].error, /not available on this connection/);
});

// ---- diag -------------------------------------------------------------------------------

test("diag: writes diag.json for the named friends", async () => {
  const h = home(); const peer = fakePeer();
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "diag", ids: [B, X] });
  await until(() => h.sent().length === 1);
  const d = JSON.parse(readFileSync(join(h.dir, "diag.json"), "utf8"));
  assert.deepEqual(d.dht, { nodes: 7 });
  assert.equal(d.friends[B].friend.pubkey, B);
  assert.deepEqual(d.friends[B].session, { established: true });
  assert.equal(d.friends[X].friend, null);
  assert.equal(h.sent()[0].delivery, "written");
});

// ---- received files ---------------------------------------------------------------------

test("received files: saved under downloads/ with the hand copy's inbox line", () => {
  const h = home(); const peer = fakePeer(); const logs = [];
  attachFileReceive({ peer, home: h.dir, log: (m) => logs.push(m) });
  peer.handlers.inline({ pubkey: N, name: "voice.m4a", fileType: "audio", data: new Uint8Array(Buffer.from("v1")), via: "offline" });
  peer.handlers.offer({ friendId: B, fileNumber: 3, name: "big.zip", size: 10 });
  peer.handlers.complete({ friendId: B, name: "big.zip", data: new Uint8Array(Buffer.from("zip")) });
  peer.handlers.complete({ friendId: B, name: "mine.zip", data: new Uint8Array(1), sending: true }); // our own send: ignored
  const inbox = h.inbox();
  assert.equal(inbox.length, 2);
  for (const m of inbox) assert.deepEqual(Object.keys(m), ["ts", "from", "text", "file"]);
  assert.equal(inbox[0].from, N);
  assert.match(inbox[0].text, /^\[audio\] voice\.m4a \(2 bytes\) saved to .*downloads\/.*-voice\.m4a$/);
  assert.equal(readFileSync(inbox[0].file, "utf8"), "v1");
  assert.match(inbox[1].text, /^\[file\] big\.zip \(3 bytes\) saved to /);
  assert.deepEqual(peer.calls.filter((c) => c.fn === "acceptFile"), [{ fn: "acceptFile", id: B, n: 3 }]);
  assert.equal(statSync(inbox[0].file).mode & 0o777, 0o600);
});

test("received files: a hostile name stays inside downloads/, and nothing is overwritten", () => {
  const h = home(); const peer = fakePeer();
  const dl = join(h.dir, "downloads");
  const iso = Date.prototype.toISOString;
  Date.prototype.toISOString = () => "2026-12-21T00:00:00.000Z"; // the same millisecond for every save
  try {
    mkdirSync(dl, { mode: 0o700 });
    writeFileSync(join(dl, "2026-12-21T00-00-00-000Z-passwd"), "already here");
    symlinkSync(join(h.dir, "victim"), join(dl, "2026-12-21T00-00-00-000Z-x.txt")); // a link must not be written through
    const names = ["../../etc/passwd", "..\\..\\x.txt", "/abs/path/passwd", ".hidden", "", "a b?c*.txt"];
    const paths = names.map((n) => saveIncomingFile({ peer, home: h.dir, from: B, name: n, data: Buffer.from(n || "empty"), type: null, via: "transfer" }));
    for (const p of paths) assert.equal(join(p, ".."), dl, p);
    assert.equal(readFileSync(join(dl, "2026-12-21T00-00-00-000Z-passwd"), "utf8"), "already here");
    assert.equal(existsSync(join(h.dir, "victim")), false);
    assert.equal(new Set(paths).size, paths.length);
    assert.deepEqual(paths.map((p) => p.slice(dl.length + 1)), [
      "2026-12-21T00-00-00-000Z-passwd-1",
      "2026-12-21T00-00-00-000Z-x-1.txt",
      "2026-12-21T00-00-00-000Z-passwd-2",
      "2026-12-21T00-00-00-000Z-hidden",
      "2026-12-21T00-00-00-000Z-file",
      "2026-12-21T00-00-00-000Z-a b_c_.txt",
    ]);
  } finally { Date.prototype.toISOString = iso; }
  assert.equal(safeFileName("x".repeat(300) + ".m4a"), "x".repeat(196) + ".m4a");
});

test("received files: a non-friend's file or a file over 50 MiB is not kept", () => {
  const h = home(); const peer = fakePeer({ friends: [{ pubkey: B, userid: B, status: "online" }, { pubkey: X, userid: X, status: "requested" }] });
  attachFileReceive({ peer, home: h.dir });
  peer.handlers.inline({ pubkey: X, name: "a.png", data: new Uint8Array(1), via: "online" });
  peer.handlers.offer({ friendId: X, fileNumber: 1, name: "a", size: 1 });
  peer.handlers.offer({ friendId: B, fileNumber: 2, name: "huge", size: 51 * 1024 * 1024 });
  assert.equal(h.inbox().length, 0);
  assert.equal(peer.calls.filter((c) => c.fn === "acceptFile").length, 0);
  assert.equal(existsSync(join(h.dir, "downloads")), false);
});

// ---- a picture a Beagle group relays as text ----------------------------------------------

const G = "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG"; // a Beagle group
const groupPic = (name, data, extra = {}) =>
  `${name}: ${JSON.stringify({ fileName: "Screenshot_20261221-101500.jpg", fileExtension: ".jpg", data, type: "image", ...extra })}`;

test("group picture in a text: saved to downloads/, the inbox text names the file", () => {
  const h = home(); const logs = [];
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 7)]);
  const r = inlineFileText({ home: h.dir, from: G, text: groupPic("Wei Li", jpg.toString("base64")), log: (m) => logs.push(m) });
  assert.match(r.text, /^Wei Li: \[image\] Screenshot_20261221-101500\.jpg \(3004 bytes\) saved to .*\/downloads\/.*-Screenshot_20261221-101500\.jpg$/);
  assert.equal(join(r.file, ".."), join(h.dir, "downloads"));
  assert.ok(r.text.endsWith(r.file));
  assert.deepEqual(readFileSync(r.file), jpg);
  assert.equal(statSync(r.file).mode & 0o777, 0o600);
  assert.ok(logs.some((l) => l.startsWith(`RECV-FILE ${G}: Screenshot_20261221-101500.jpg image 3004 bytes`)));
  // no "Name: " prefix (a friend's client sending the same shape directly), and a hostile name
  const r2 = inlineFileText({ home: h.dir, from: G, text: JSON.stringify({ fileName: "../../.ssh/authorized_keys", data: "aGk=", type: "text" }) });
  assert.match(r2.text, /^\[text\] authorized_keys \(2 bytes\) saved to /);
  assert.equal(join(r2.file, ".."), join(h.dir, "downloads"));
  // ordinary texts, and JSON that is not an inline file, are left alone
  for (const t of ["hello", 'Wei: {"fileName":"a.jpg"}', 'Wei: {"fileName":"a.jpg","data":"aGk="}', 'Wei: {"fileName":"a.jpg","data":"aGk=","type":"image"', '{"text":"see \\"data\\" and \\"fileName\\""}'])
    assert.equal(inlineFileText({ home: h.dir, from: G, text: t }), null, t);
  assert.equal(readdirSync(join(h.dir, "downloads")).length, 2);
});

test("group picture in a text: bad base64 or over 50 MiB keeps the text, data cut, nothing saved", () => {
  const h = home(); const logs = [];
  const bad = inlineFileText({ home: h.dir, from: G, text: groupPic("Ann", "not base64 at all!!" + "x".repeat(5000)), log: (m) => logs.push(m) });
  assert.equal(bad.file, undefined);
  assert.ok(bad.text.startsWith("Ann: {"), bad.text.slice(0, 40));
  assert.ok(bad.text.length < 400, `text kept short (${bad.text.length})`);
  const o = JSON.parse(bad.text.slice("Ann: ".length));
  assert.equal(o.fileName, "Screenshot_20261221-101500.jpg");
  assert.equal(o.type, "image");
  assert.match(o.data, /^not base64 at all!!x+… \[5019 characters cut: not base64\]$/);
  // over the size cap (checked before decoding): kept short too
  const big = "A".repeat(Math.ceil((FILE_MAX + 10) / 3) * 4);
  const tooBig = inlineFileText({ home: h.dir, from: G, text: groupPic("Ann", big), log: (m) => logs.push(m) });
  assert.equal(tooBig.file, undefined);
  assert.ok(tooBig.text.length < 400);
  assert.match(JSON.parse(tooBig.text.slice(5)).data, /characters cut: over 52428800 bytes\]$/);
  assert.equal(existsSync(join(h.dir, "downloads")), false);
  assert.equal(logs.filter((l) => l.includes("not kept")).length, 2);
});

test("node.mjs writes the group picture's short text (and file) to the inbox, not the base64", () => {
  const src = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  const onText = src.indexOf("peer.onText(");
  const inbox = src.indexOf('appendFileSync(P("inbox.jsonl")', onText);
  assert.ok(src.indexOf("inlineFileText(", onText) > onText && src.indexOf("inlineFileText(", onText) < inbox);
  const line = src.slice(inbox, src.indexOf("\n", inbox));
  assert.ok(!line.includes("text: msg.text"), line);
  assert.ok(line.includes("file: f.file"), line);
});

test("node.mjs: an offline message is marked seen only after its inbox line is written, and a failed write throws", () => {
  // peer >= 0.1.196 deletes an offline message from the relay only after onText returns. If the
  // seen mark came first, a failed write would make the relay's re-delivery a "duplicate": lost.
  const src = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  const onText = src.indexOf("peer.onText(");
  const end = src.indexOf("peer.onFriendRequest(", onText);
  const body = src.slice(onText, end);
  const append = body.indexOf('appendFileSync(P("inbox.jsonl")');
  assert.ok(append > 0);
  assert.ok(body.indexOf("_seen.set(") > append, "seen mark after the append");
  assert.ok(body.includes("throw e"), "a failed write is rethrown");
  assert.ok(body.includes("msg.offlineId"), "re-deliveries dedupe on offlineId");
  const req = src.slice(end, src.indexOf("await peer.start()", end));
  assert.ok(req.includes("throw e"), "a failed requests.jsonl write is rethrown");
  assert.ok(!/await peer\.acceptFriendRequest/.test(req), "the auto-accept does not hold the relay's delete");
});

test("offline inline file: a failed save throws (the relay keeps it); an online one is only logged", () => {
  const h = home(); const logs = [];
  let handler;
  const peer = { onInlineFile: (cb) => { handler = cb; }, friends: () => [{ pubkey: B, userid: B }] };
  const notADir = join(h.dir, "a-file");
  writeFileSync(notADir, "x");                 // downloads/ cannot be made under it
  attachFileReceive({ peer, home: notADir, log: (l) => logs.push(l) });
  const evt = (via) => ({ pubkey: B, name: "a.png", data: new Uint8Array([1, 2, 3]), fileType: "image", via });
  assert.throws(() => handler(evt("offline")));
  assert.doesNotThrow(() => handler(evt("online")));
  assert.equal(logs.filter((l) => l.includes("FILE save failed")).length, 2);
});

// ---- canary -----------------------------------------------------------------------------

test("canary: a request is answered, an answer goes to canary.jsonl, neither to the inbox", async () => {
  const h = home(); const peer = fakePeer();
  assert.equal(handleCanary({ peer, home: h.dir, msg: { pubkey: B, text: "MESH-CANARY-REQ 1734-42" } }), true);
  assert.equal(handleCanary({ peer, home: h.dir, msg: { pubkey: B, text: "MESH-CANARY-ACK 1734-41" } }), true);
  assert.equal(handleCanary({ peer, home: h.dir, msg: { pubkey: B, text: "hello MESH-CANARY-REQ" } }), false);
  await sleep(10);
  assert.deepEqual(peer.calls.filter((c) => c.fn === "sendText").map((c) => [c.to, c.text]), [[B, "MESH-CANARY-ACK 1734-42"]]);
  const c = jsonl(join(h.dir, "canary.jsonl"));
  assert.deepEqual(c.map((x) => [x.from, x.ack]), [[B, "1734-41"]]);
  assert.equal(existsSync(join(h.dir, "inbox.jsonl")), false);
});

test("node.mjs runs the canary check before the inbox and registers file receive", () => {
  const src = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  const onText = src.indexOf("peer.onText(");
  assert.ok(onText > 0);
  assert.ok(src.indexOf("handleCanary(", onText) < src.indexOf('appendFileSync(P("inbox.jsonl")', onText));
  assert.ok(src.indexOf("attachFileReceive(") > 0 && src.indexOf("attachFileReceive(") < src.indexOf("await peer.start()"));
});

test("received files: an offer over the limit is cancelled, not just left unaccepted (the SDK would ack it anyway)", () => {
  const h = home(); const peer = fakePeer(); const logs = [];
  attachFileReceive({ peer, home: h.dir, log: (m) => logs.push(m) });
  peer.handlers.offer({ friendId: B, fileNumber: 7, name: "huge.bin", size: FILE_MAX + 1 });
  assert.deepEqual(peer.calls.filter((c) => /File$/.test(c.fn)), [{ fn: "cancelFile", id: B, n: 7, sending: false }]);
  assert.ok(logs.some((l) => /^FILE offer refused /.test(l)));
});
