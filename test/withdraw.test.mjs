// `mesh files` and `mesh withdraw` (feedback#357). A fake peer, made-up IDs, temporary homes,
// no network and no port. Run: npm test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOutbox as create, OUTBOX_COMMANDS } from "../outbox.mjs";
import { createMcp } from "../mcp.mjs";
import { listFiles, requestWithdraw, withdrawRefusal } from "../files-withdraw.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MESH = join(ROOT, "mesh");
const A = "FakeFriendAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "FakeFriendBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const live = [], dirs = [], kids = [];
afterEach(async () => {
  for (const ob of live.splice(0)) ob.stop();
  for (const k of kids.splice(0)) await stopKid(k);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what = "condition", ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await sleep(5); }
  throw new Error(`timed out waiting for ${what}`);
}
const jsonl = (f) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const slow = { tickMs: 10, retryBaseMs: 600_000, retryMaxMs: 600_000, sendFile: { inlineAckMs: 20 } };

function home({ commands = OUTBOX_COMMANDS, up = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mesh-withdraw-"));
  dirs.push(dir);
  const P = (f) => join(dir, f);
  mkdirSync(P("mine"));
  writeFileSync(P("friends.json"), JSON.stringify([{ pubkey: A, userid: A, name: "Tess", status: "offline" }, { pubkey: B, userid: B, name: "", status: "offline" }]));
  if (up) {
    writeFileSync(P("peerd.pid"), String(process.pid));
    writeFileSync(P("status.json"), JSON.stringify({ online: true, pid: process.pid, ts: new Date().toISOString(), ...(commands ? { commands } : {}) }));
  }
  return {
    dir, P,
    file: (name, text) => { const p = join(dir, "mine", name); writeFileSync(p, text); return p; },
    put: (c) => appendFileSync(P("outbox.jsonl"), JSON.stringify(c) + "\n"),
    state: () => JSON.parse(readFileSync(P(".outbox.state.json"), "utf8")),
    sent: () => jsonl(P("sent.jsonl")),
    copies: () => existsSync(P("files-waiting")) ? readdirSync(P("files-waiting")) : [],
  };
}

// Every call that could reach a friend is recorded. hold: transfers stay open until finish().
function fakePeer({ status = "offline", hold = false, inline = async () => ({ delivery: "offline" }), native = false } = {}) {
  const calls = [], on = {}, open = [];
  const fr = [{ pubkey: A, userid: A, name: "Tess", status, protoVersion: 2 }, { pubkey: B, userid: B, name: "", status, protoVersion: 2 }];
  return {
    calls, fr,
    online: (id = A) => { fr.find((f) => f.pubkey === id).status = "online"; },
    finish: () => { for (const f of open.splice(0)) f(); },
    friends: () => fr.map((f) => ({ ...f })),
    isNativeFriend: () => native,
    onFileComplete: (cb) => { on.complete = cb; },
    sendFile(to, data, o) {
      calls.push({ fn: "transfer", to, id: o.fileId, name: o.name, text: Buffer.from(data).toString() });
      const end = () => on.complete({ friendId: to, fileId: o.fileId, sending: true });
      if (hold) open.push(end); else setTimeout(end, 2);
      return o.fileId;
    },
    sendTextUntilAck: async (to) => { calls.push({ fn: "inline", to }); return inline(); },
    sendInlineFile: async (to) => { calls.push({ fn: "native", to }); return inline(); },
    sendFileViaExpress: async (to) => { calls.push({ fn: "group", to }); return inline(); },
    sendText: async (to) => { calls.push({ fn: "text", to }); return { delivery: "acked" }; },
    sendTextViaExpress: async (to) => { calls.push({ fn: "express", to }); },
  };
}
function daemon(h, peer, o = {}) {
  const ob = create({ peer, home: h.dir, hasExpress: false, ...slow, ...o });
  live.push(ob);
  ob.start();
  return ob;
}
async function queue(h, path, to = A, extra = {}) {
  const ref = `r${Math.random()}`;
  h.put({ type: "send-file", to, path, ref, ...extra });
  const job = () => h.state().queue.find((j) => j.cmd.ref === ref);
  await until(() => job()?.lastError && !job().runningSince, "a waiting file");
  return job().fileNo;
}
const ask = (h, n, o = {}) => requestWithdraw(h.dir, n, { pollMs: 5, waitMs: 4000, ...o });

function cli(h, ...args) {
  const env = { ...process.env, HOME: h.dir, DECENT_PEER_HOME: h.dir, MESH_HOST_DIR: h.P("nohost") };
  delete env.MESH_ID; delete env.MESH_VIA;
  return new Promise((res) => {
    const p = spawn(process.execPath, [MESH, ...args], { env });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code) => res({ code, out, err }));
  });
}

test("mesh files: one line per file, name or short id, --json; empty", async () => {
  const h = home(), peer = fakePeer({ hold: true });
  daemon(h, peer);
  assert.deepEqual(await cli(h, "files"), { code: 0, out: "no files waiting\n", err: "" });
  assert.deepEqual(JSON.parse((await cli(h, "files", "--json")).out), []);
  await queue(h, h.file("one.txt", "12345"));
  await queue(h, h.file("two.txt", "x".repeat(2048)), B);
  peer.online(B);
  await until(() => peer.calls.length === 1);
  const lines = (await cli(h, "files")).out.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^1 {2}Tess {2}one\.txt {2}5 bytes {2}since \d{4}-\d\d-\d\d \d\d:\d\d {2}waiting$/);
  assert.match(lines[1], /^2 {2}FakeFrie…bbbb {2}two\.txt {2}2 KB {2}since .* {2}going out$/);
  const j = JSON.parse((await cli(h, "files", "--json")).out);
  assert.deepEqual(j.map((f) => [f.number, f.to, f.toName, f.name, f.bytes, f.state]), [[1, A, "Tess", "one.txt", 5, "waiting"], [2, B, null, "two.txt", 2048, "going out"]]);
  assert.ok(Date.now() - Date.parse(j[0].since) < 60_000);
});

test("withdrawn: exit 0, the copy is gone, the original stays, the friend gets nothing later", async () => {
  const h = home(), peer = fakePeer();
  daemon(h, peer);
  const src = h.file("draft.txt", "version 1");
  const n = await queue(h, src, A, { wait: -5 });
  assert.equal(h.copies().length, 1);
  const r = await cli(h, "withdraw", String(n));
  assert.equal(r.code, 0);
  assert.equal(r.out, `withdrawn (file ${n}: "draft.txt" -> Tess)\n`);
  assert.deepEqual(h.copies(), []);
  assert.equal(readFileSync(src, "utf8"), "version 1");
  peer.online();
  await sleep(100);
  assert.deepEqual(peer.calls, [], "nothing at all went to the friend");
  assert.deepEqual(h.sent(), []);
  assert.equal(existsSync(h.P("deadletter.jsonl")), false);
  assert.equal(existsSync(h.P("inbox.jsonl")), false);
  const again = await cli(h, "withdraw", String(n));
  assert.equal(again.code, 1);
  assert.match(again.out, /^already withdrawn/);
});

test("two files with the same name: only the chosen one goes; numbers stay", async () => {
  const h = home(), peer = fakePeer();
  daemon(h, peer);
  const src = h.file("report.md", "old version");
  const first = await queue(h, src);
  writeFileSync(src, "better version");
  const second = await queue(h, src);
  assert.notEqual(first, second);
  assert.equal((await ask(h, first)).result, "withdrawn");
  assert.deepEqual(listFiles(h.dir).map((f) => f.number), [second]);
  assert.equal((await ask(h, first)).result, "already-withdrawn");
  assert.equal(h.copies().length, 1);
  peer.online();
  await until(() => h.sent().length === 1);
  assert.deepEqual(peer.calls.map((c) => c.text), ["better version"]);
  assert.equal(h.sent()[0].fileNo, second);
});

test("going out and delivered: refused, and the file goes on as before", async () => {
  const h = home(), peer = fakePeer({ hold: true });
  daemon(h, peer);
  const n = await queue(h, h.file("a.bin", "abc"));
  peer.online();
  await until(() => peer.calls.length === 1);
  let r = await cli(h, "withdraw", String(n));
  assert.equal(r.code, 1);
  assert.match(r.out, /^already going out, not withdrawn/);
  assert.equal(h.copies().length, 1);
  peer.finish();
  await until(() => h.sent().length === 1);
  r = await cli(h, "withdraw", String(n), "--json");
  assert.equal(r.code, 1);
  const j = JSON.parse(r.out);
  assert.equal(j.withdrawn, false);
  assert.equal(j.result, "delivered");
  assert.match(j.message, /^already delivered \(/);
  assert.equal(peer.calls.length, 1);
});

test("in the mailbox: says so; send-file prints the number", async () => {
  const h = home(), peer = fakePeer();
  daemon(h, peer, { hasExpress: true });
  const s = await cli(h, "send-file", A, h.file("small.txt", "hi"));
  assert.equal(s.code, 0);
  assert.match(s.out, /^left on the mail server: .* \(file 1\)\n$/);
  const r = await cli(h, "withdraw", "1");
  assert.equal(r.code, 1);
  assert.match(r.out, /^already delivered to the mailbox, can't be withdrawn/);
  h.put({ type: "send-file", to: B, path: h.file("g.txt", "g"), group: true });
  await until(() => h.sent().length === 2);
  assert.equal((await ask(h, 2)).result, "mailbox");
});

test("no such file, given up, unconfirmed", async () => {
  const h = home(), peer = fakePeer({ status: "online", native: true, inline: async () => ({ delivery: "accepted" }) });
  daemon(h, peer);
  for (const n of ["99", "abc"]) {
    const r = await cli(h, "withdraw", n);
    assert.equal(r.code, 1);
    assert.match(r.out, /^no such file/);
  }
  assert.equal((await cli(h, "withdraw")).code, 1);
  h.put({ type: "send-file", to: A, path: h.P("missing") });
  h.put({ type: "send-file", to: B, path: h.file("u.bin", "u") });
  await until(() => h.sent().length === 1 && existsSync(h.P("deadletter.jsonl")));
  assert.match((await ask(h, 1)).message, /^already given up, not sent .*file not found/);
  assert.match((await ask(h, 2)).message, /^already sent \(not confirmed\)/);
});

test("send-file names the number, and reports a withdrawal made while it waits", async () => {
  const h = home();
  daemon(h, fakePeer());
  const r = await cli(h, "send-file", A, h.file("w.txt", "w"), "--wait", "1");
  assert.equal(r.code, 2);
  assert.match(r.out, /To take it back: mesh withdraw 1/);
  const pending = cli(h, "send-file", A, h.file("v.txt", "v"), "--wait", "10");
  await until(() => h.state().queue.some((j) => j.fileNo === 2 && j.lastError));
  await ask(h, 2);
  const v = await pending;
  assert.equal(v.code, 1);
  assert.match(v.out, /^withdrawn: "v\.txt"/);
});

test("race: exactly one outcome, whichever comes first", async () => {
  for (const order of ["withdraw-first", "online-first"]) {
    const h = home(), peer = fakePeer({ hold: true });
    const ob = daemon(h, peer);
    const n = await queue(h, h.file("race.txt", "race"));
    ob.stop();
    let p;
    if (order === "withdraw-first") { peer.online(); p = ask(h, n); ob.tick(); }
    else { peer.online(); ob.tick(); p = ask(h, n); ob.tick(); }
    const r = await p;
    ob.tick(); peer.finish(); await sleep(20);
    if (order === "withdraw-first") { assert.equal(r.result, "withdrawn"); assert.equal(peer.calls.length, 0); }
    else { assert.equal(r.result, "going-out"); assert.equal(peer.calls.length, 1); assert.equal(h.sent().length, 1); }
  }
});

test("a try that broke off part way: withdrawn, with a note", async () => {
  const h = home(), peer = fakePeer({ inline: async () => { throw new Error("fetch failed"); } });
  daemon(h, peer, { hasExpress: true });
  const r = await ask(h, await queue(h, h.file("p.bin", "p")));
  assert.equal(r.result, "withdrawn");
  assert.match(r.message, /^withdrawn .*Note: an earlier try broke off/);
  const h2 = home(), p2 = fakePeer({ inline: async () => { throw new Error("failed status=413"); } });
  daemon(h2, p2, { hasExpress: true });
  assert.equal((await ask(h2, await queue(h2, h2.file("q.bin", "q")))).note, undefined, "a refused upload left nothing behind");
});

test("the user's file is never deleted, whatever the state says", async () => {
  const h = home();
  const src = h.file("keep.txt", "mine");
  mkdirSync(h.P("files-waiting"));
  const own = h.P("files-waiting/0-0123456789abcdef");
  writeFileSync(own, "also mine");
  const job = (line, path, waiting) => ({ line, cmd: { type: "send-file", to: A, path }, key: `file:${A}`, attempts: 1, firstAt: Date.now(), nextAt: Date.now() + 600_000, file: { sha256: "0", tried: [], waiting } });
  writeFileSync(h.P(".outbox.state.json"), JSON.stringify({ cursor: 0, queue: [job(0, src, src), job(1, own, own)] }));
  daemon(h, fakePeer());
  assert.deepEqual(listFiles(h.dir).map((f) => f.number), [1, 2], "jobs from an older daemon get numbers");
  assert.equal((await ask(h, 1)).result, "withdrawn");
  assert.equal((await ask(h, 2)).result, "withdrawn");
  assert.ok(existsSync(src) && existsSync(own));
});

test("numbers go on after the state file is lost; a late request is dropped; requests are served before sending starts", async () => {
  const h = home(), peer = fakePeer();
  writeFileSync(h.P("sent.jsonl"), JSON.stringify({ type: "send-file", fileNo: 7, delivery: "delivered", to: A, name: "x" }) + "\n");
  const ob = daemon(h, peer);
  assert.equal(await queue(h, h.file("n.txt", "n")), 8);
  ob.stop();
  const late = await ask(h, 8, { waitMs: 20, graceMs: 10 });
  assert.equal(late.result, "no-answer");
  const ob2 = create({ peer, home: h.dir, hasExpress: false, ...slow });
  live.push(ob2);
  peer.online();
  ob2.hold();
  await sleep(40);
  assert.equal(listFiles(h.dir).length, 1, "the expired request did nothing");
  assert.equal((await ask(h, 8)).result, "withdrawn");
  ob2.start();
  await sleep(40);
  assert.deepEqual(peer.calls, []);
});

test("old daemon: only 'restart the daemon to use this'; no daemon: nothing written", async () => {
  for (const commands of [OUTBOX_COMMANDS.filter((c) => c !== "withdraw"), null]) {
    const h = home({ commands });
    const before = readdirSync(h.dir).sort();
    for (const args of [["withdraw", "1"], ["files"]]) assert.deepEqual(await cli(h, ...args), { code: 1, out: "", err: "restart the daemon to use this\n" });
    assert.deepEqual(readdirSync(h.dir).sort(), before);
    const mcp = createMcp({ home: h.dir, log: () => {} });
    assert.equal((await mcp.tools.withdraw_file.run({ number: 1 })).error, "restart the daemon to use this");
    assert.equal((await mcp.tools.files.run({})).error, "restart the daemon to use this");
  }
  const h = home({ up: false });
  const r = await cli(h, "withdraw", "1");
  assert.equal(r.code, 1);
  assert.match(r.err, /daemon is not running/);
  assert.equal(existsSync(h.P("outbox.jsonl")), false);
});

test("just restarted: the previous daemon's status is not taken for an old daemon", async () => {
  const h = home();
  writeFileSync(h.P("status.json"), JSON.stringify({ online: false, pid: 999999, commands: ["send"] }));
  setTimeout(() => writeFileSync(h.P("status.json"), JSON.stringify({ online: true, pid: process.pid, commands: OUTBOX_COMMANDS })), 150);
  assert.equal(await withdrawRefusal(h.dir), null);
});

test("mcp: files and withdraw_file follow the same rules", async () => {
  const h = home(), peer = fakePeer({ hold: true });
  daemon(h, peer);
  const mcp = createMcp({ home: h.dir, receiptWaitMs: 600, log: () => {} });
  const call = async (name, args = {}) => (await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
  const s = (await call("send_file", { to: A, path: h.file("m.txt", "m") })).structuredContent;
  assert.equal(s.delivery, "waiting");
  assert.equal(s.number, 1);
  await queue(h, h.file("m2.txt", "m2"), B);
  assert.deepEqual((await call("files")).structuredContent.files.map((f) => f.number), [1, 2]);
  const ok = await call("withdraw_file", { number: 1 });
  assert.equal(ok.isError, false);
  assert.equal(ok.structuredContent.withdrawn, true);
  peer.online(B);
  await until(() => peer.calls.length === 1);
  const no = await call("withdraw_file", { number: 2 });
  assert.equal(no.isError, true);
  assert.match(no.structuredContent.error, /^already going out, not withdrawn/);
  peer.finish();
  await until(() => h.sent().length === 1);
  assert.match((await call("withdraw_file", { number: 2 })).structuredContent.error, /^already delivered/);
  assert.match((await call("withdraw_file", { number: 50 })).structuredContent.error, /^no such file/);
  const off = createMcp({ home: h.dir, daemonRunning: () => false, log: () => {} });
  const r = (await off.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "withdraw_file", arguments: { number: 1 } } })).result;
  assert.match(r.structuredContent.error, /run `mesh start`/);
});

test("help lists both commands", async () => {
  const r = await cli(home({ up: false }), "help");
  assert.match(r.out, /mesh files \[--json\]/);
  assert.match(r.out, /mesh withdraw <number>/);
});

// ---- two real processes ---------------------------------------------------------------------
async function startKid(h) {
  const k = fork(join(ROOT, "test", "fake-daemon.mjs"), [], { env: { ...process.env, DECENT_PEER_HOME: h.dir, FAKE_FRIEND: A } });
  kids.push(k);
  await new Promise((res, rej) => { k.once("message", res); k.once("exit", (c) => rej(new Error(`fake daemon exited ${c}`))); });
  return k;
}
async function stopKid(k) {
  if (k.exitCode !== null || k.signalCode !== null) return;
  const gone = new Promise((r) => k.once("exit", r));
  k.kill("SIGKILL");
  await gone;
}

test("restart: a withdrawn file stays withdrawn in a new daemon process", async () => {
  const h = home({ up: false });
  let k = await startKid(h);
  const n1 = await queue(h, h.file("one.txt", "one"));
  const n2 = await queue(h, h.file("two.txt", "two"));
  assert.equal((await cli(h, "withdraw", String(n1))).code, 0);
  await stopKid(k);
  writeFileSync(h.P("fake-online"), "");
  k = await startKid(h);
  await until(() => h.sent().length === 1, "the other file");
  await sleep(100);
  assert.deepEqual(jsonl(h.P("fake-calls.jsonl")).map((c) => c.text), ["two"]);
  assert.equal(h.sent()[0].fileNo, n2);
  assert.match((await cli(h, "withdraw", String(n1))).out, /^already withdrawn/);
  rmSync(h.P("fake-online"));
  assert.equal(await queue(h, h.file("three.txt", "3")), n2 + 1);
});

test("race across processes: each file is withdrawn or sent, once, and the answer is true", async () => {
  const h = home({ up: false });
  await startKid(h);
  for (let i = 0; i < 8; i++) {
    rmSync(h.P("fake-online"), { force: true });
    const n = await queue(h, h.file(`r${i}.txt`, `r${i}`));
    if (i % 2) { writeFileSync(h.P("fake-online"), ""); await sleep(i * 4); }
    const both = Promise.all([ask(h, n), ask(h, n)]);
    if (!(i % 2)) writeFileSync(h.P("fake-online"), "");
    const rs = await both;
    await until(() => h.state().queue.length === 0);
    const won = rs.filter((r) => r.withdrawn).length;
    const sent = jsonl(h.P("fake-calls.jsonl")).filter((c) => c.text === `r${i}`).length;
    assert.equal(won + sent, 1, JSON.stringify(rs));
    for (const r of rs) if (!r.withdrawn) assert.ok((won ? ["already-withdrawn"] : ["going-out", "delivered"]).includes(r.result), r.result);
  }
  assert.deepEqual(h.copies(), []);
});
