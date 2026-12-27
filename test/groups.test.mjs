// Files to a group (feedback#325): only the offline file message through the mail server, up to
// 5 MB, never a direct transfer or an inline message (a group relays that as text).
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOutbox as create } from "../outbox.mjs";
import { GROUP_MESSAGE_MAX, forgetGroup, groupMessageBytes, groupSign, groupTooLarge, isGuessedGroup, isKnownGroup, knownGroups, noteGroupText, rememberGroup } from "../groups.mjs";

const MESH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mesh");
const live = [], dirs = [];
const createOutbox = (o) => { const ob = create(o); live.push(ob); return ob; };
afterEach(() => { for (const ob of live.splice(0)) ob.stop(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return; await sleep(10); } throw new Error("timed out"); }
const jsonl = (f) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
function home() {
  const dir = mkdtempSync(join(tmpdir(), "mesh-groups-"));
  dirs.push(dir);
  const file = (name, content) => { const p = join(dir, name); writeFileSync(p, content); return p; };
  const put = (...cmds) => { for (const c of cmds) appendFileSync(join(dir, "outbox.jsonl"), JSON.stringify(c) + "\n"); };
  return { dir, file, put, sent: () => jsonl(join(dir, "sent.jsonl")), dead: () => jsonl(join(dir, "deadletter.jsonl")) };
}
const G = "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG";
const fast = { tickMs: 20, retryBaseMs: 100, retryMaxMs: 400, sendFile: { inlineAckMs: 50 } };

function groupPeer({ status = "online", mailFails = 0 } = {}) {
  const calls = [];
  let fails = mailFails;
  return {
    calls,
    friends: () => [{ pubkey: G, userid: G, status, protoVersion: 0 }],
    isNativeFriend: () => true,
    onFileProgress() {}, onFileComplete() {}, onFileCancel() {},
    sendFile(to, data, o) { calls.push({ fn: "transfer", name: o.name }); return o.fileId; },
    async sendTextUntilAck(to) { calls.push({ fn: "inline", to }); return { delivery: "acked" }; },
    async sendInlineFile(to, o) { calls.push({ fn: "native-inline", name: o.name }); return { delivery: "acked" }; },
    async sendFileViaExpress(to, f) {
      calls.push({ fn: "mail", to, name: f.name, bytes: f.data.length });
      if (fails-- > 0) throw new Error("fetch failed");
      return { delivery: "offline", fileId: "x" };
    },
    sendText: async () => ({ delivery: "acked" }),
  };
}

test("a group shows itself by what it relays, as the Android app reads it", () => {
  assert.equal(groupSign('CGP1 {"type":"carrier_group_message"}'), "cgp1");
  assert.equal(groupSign("Noor: hello all\n[2026-12-26 10:04:05]"), "relay");
  assert.equal(groupSign("hello"), null);
  assert.equal(groupSign("Noor: hello all"), null, "no stamp: a friend's ordinary text");
  assert.equal(groupSign("see https://x.y/z\n[2026-12-26 10:04:05]"), null);
  assert.equal(groupSign("solana:9xQe…\n[2026-12-26 10:04:05]"), null, "a payment link is not a name");
});

test("remembered once, in groups.json, by either id", () => {
  const h = home();
  assert.equal(isKnownGroup(h.dir, G), false);
  assert.equal(rememberGroup(h.dir, G, "relay"), true);
  assert.equal(rememberGroup(h.dir, G, "cgp1"), false);
  assert.equal(knownGroups(h.dir)[G].how, "relay");
  assert.equal(isKnownGroup(h.dir, "other", G), true);
});

test("the limit: 5 MB less the group's 1 KiB, Plus or not", () => {
  assert.equal(GROUP_MESSAGE_MAX, 5 * 1024 * 1024 - 1024);
  assert.equal(groupTooLarge("a.pdf", 4 * 1024 * 1024), null);
  assert.match(groupTooLarge("a.pdf", 5 * 1024 * 1024), /too large for a group.*5 MB/);
  const meta = groupMessageBytes("a.pdf", 5_000_000) - 5_000_000;
  assert.equal(groupTooLarge("a.pdf", GROUP_MESSAGE_MAX - meta), null);
  assert.notEqual(groupTooLarge("a.pdf", GROUP_MESSAGE_MAX - meta + 1), null);
});

test("a known group, online: through the mail server only; 'sent-to-group', never 'delivered'", async () => {
  const h = home(), peer = groupPeer();
  rememberGroup(h.dir, G, "relay");
  const p = h.file("plan.pdf", Buffer.alloc(300_000, 7));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g1" });
  await until(() => h.sent().length === 1);
  const [r] = h.sent();
  assert.equal(r.delivery, "sent-to-group"); assert.equal(r.via, "mail-server"); assert.equal(r.group, true);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["mail"]);
  assert.equal(peer.calls[0].bytes, 300_000);
});

test("--group the first time: remembered, and the same way", async () => {
  const h = home(), peer = groupPeer({ status: "offline" });
  const p = h.file("a.jpg", Buffer.alloc(1000, 1));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g2", group: true });
  await until(() => h.sent().length === 1);
  assert.equal(h.sent()[0].delivery, "sent-to-group");
  assert.equal(knownGroups(h.dir)[G].how, "--group");
  assert.deepEqual(peer.calls.map((c) => c.fn), ["mail"]);
});

test("over 5 MB to a group: given up at once, nothing sent, never queued for later", async () => {
  const h = home(), peer = groupPeer();
  rememberGroup(h.dir, G, "cgp1");
  const p = h.file("big.mov", Buffer.alloc(6 * 1024 * 1024, 1));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g3" });
  await until(() => h.dead().length === 1);
  assert.match(h.dead()[0].error, /too large for a group/);
  assert.deepEqual(peer.calls, []);
});

test("the mail server failed: tried again there, never a transfer or inline", async () => {
  const h = home(), peer = groupPeer({ mailFails: 2 });
  rememberGroup(h.dir, G, "relay");
  const p = h.file("n.txt", "notes");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g4" });
  await until(() => h.sent().length === 1);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["mail", "mail", "mail"]);
});

test("not a group: unchanged (a native friend online gets the inline file)", async () => {
  const h = home(), peer = groupPeer();
  const p = h.file("n.txt", "notes");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g5" });
  await until(() => h.sent().length === 1);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["native-inline"]);
});

test("the command line refuses over 5 MB to a group before queueing it", () => {
  const h = home();
  writeFileSync(join(h.dir, "friends.json"), JSON.stringify([{ pubkey: G, userid: G, name: "Team", status: "online" }]));
  const p = h.file("big.bin", Buffer.alloc(6 * 1024 * 1024, 1));
  const r = spawnSync(process.execPath, [MESH, "send-file", G, p, "--group", "--wait", "0"], { env: { ...process.env, DECENT_PEER_HOME: h.dir }, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr, /not sent: too large for a group/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
  assert.doesNotMatch(r.stderr, /--no-group/, "--group: not a guess");
  // A group known from its texts, without --group: the same, and the way back is named.
  rememberGroup(h.dir, G, "relay");
  const r2 = spawnSync(process.execPath, [MESH, "send-file", G, p, "--wait", "0"], { env: { ...process.env, DECENT_PEER_HOME: h.dir }, encoding: "utf8" });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /too large for a group.*--no-group/);
  assert.equal(existsSync(join(h.dir, "outbox.jsonl")), false);
  // --no-group: queued as a friend's file, with the flag for the daemon.
  spawnSync(process.execPath, [MESH, "send-file", G, p, "--no-group", "--wait", "0"], { env: { ...process.env, DECENT_PEER_HOME: h.dir }, encoding: "utf8" });
  const [q] = readFileSync(join(h.dir, "outbox.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(q.noGroup, true);
  assert.equal(q.group, undefined);
  const both = spawnSync(process.execPath, [MESH, "send-file", G, p, "--group", "--no-group"], { env: { ...process.env, DECENT_PEER_HOME: h.dir }, encoding: "utf8" });
  assert.equal(both.status, 1);
});

test("node.mjs notes every received text for groups", () => {
  const node = readFileSync(new URL("../node.mjs", import.meta.url), "utf8");
  assert.match(node, /noteGroupText\(home, msg\.pubkey, msg\.text\)/);
});

const stamp = "\n[2026-12-26 04:20:00]";
test("CGP1 counts at once; 'Name: text [time]' only from two different names", () => {
  const h = home();
  assert.equal(noteGroupText(h.dir, "A", "Note: backup done" + stamp), null);
  assert.equal(isKnownGroup(h.dir, "A"), false, "one agent line is not a group");
  assert.equal(noteGroupText(h.dir, "A", "Note: backup done again" + stamp), null);
  assert.equal(isKnownGroup(h.dir, "A"), false, "the same name twice is not a group");
  assert.equal(noteGroupText(h.dir, "A", "hello"), null);
  assert.equal(noteGroupText(h.dir, "A", "Noor: hi all" + stamp), "relay");
  assert.equal(isKnownGroup(h.dir, "A"), true);
  assert.equal(isGuessedGroup(h.dir, "A"), true);
  assert.equal(noteGroupText(h.dir, "C", 'CGP1 {"type":"carrier_group_message"}'), "cgp1");
  assert.equal(isKnownGroup(h.dir, "C"), true);
});

test("--no-group: forgotten, and later texts do not bring it back; --group does", () => {
  const h = home();
  noteGroupText(h.dir, "A", "CGP1 {}");
  assert.equal(forgetGroup(h.dir, "A"), true);
  assert.equal(isKnownGroup(h.dir, "A"), false);
  assert.equal(noteGroupText(h.dir, "A", "CGP1 {}"), null);
  assert.equal(noteGroupText(h.dir, "A", "Noor: hi" + stamp), null);
  assert.equal(noteGroupText(h.dir, "A", "Lee: hi" + stamp), null);
  assert.equal(isKnownGroup(h.dir, "A"), false);
  assert.equal(rememberGroup(h.dir, "A", "--group"), true, "the user's own --group wins");
  assert.equal(isKnownGroup(h.dir, "A"), true);
  assert.equal(isGuessedGroup(h.dir, "A"), false);
});

test("--no-group on send-file: a known group's file goes the friend's way, and stays so", async () => {
  const h = home(), peer = groupPeer();
  rememberGroup(h.dir, G, "relay");
  const p = h.file("n.txt", "notes");
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g6", noGroup: true });
  await until(() => h.sent().length === 1);
  assert.deepEqual(peer.calls.map((c) => c.fn), ["native-inline"]);
  assert.equal(knownGroups(h.dir)[G].not, true);
  assert.equal(noteGroupText(h.dir, G, "CGP1 {}"), null);
});

test("a size refusal names --no-group only when the friend was guessed to be a group", async () => {
  assert.match(groupTooLarge("a.mov", 6 * 1024 * 1024, undefined, true), /--no-group/);
  assert.doesNotMatch(groupTooLarge("a.mov", 6 * 1024 * 1024, undefined, false), /--no-group/);
  const h = home(), peer = groupPeer();
  noteGroupText(h.dir, G, "CGP1 {}");
  const p = h.file("big.mov", Buffer.alloc(6 * 1024 * 1024, 1));
  createOutbox({ peer, home: h.dir, hasExpress: true, ...fast }).start();
  h.put({ type: "send-file", to: G, path: p, ref: "g7" });
  h.put({ type: "send-file", to: G, path: p, ref: "g8", group: true });
  await until(() => h.dead().length === 2);
  const [a, b] = h.dead();
  assert.match(a.error, /taken for a group from the messages it sent.*--no-group/);
  assert.doesNotMatch(b.error, /--no-group/, "--group was said: not a guess");
});
