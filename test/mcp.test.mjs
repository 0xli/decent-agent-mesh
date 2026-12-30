// `mesh mcp` tests: the stdio MCP server against a stand-in daemon (this test process plays
// peerd: its pid is in peerd.pid, it writes status.json / friends.json and turns outbox lines
// into sent.jsonl receipts). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createMcp, serveStdio } from "../mcp.mjs";

const MESH = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "mesh");
const FRIEND = "5uJ3x2N9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; // 44 base58 chars: a userid
const STRANGER = "9ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
const ADDRESS = "by7wXqRijyBjz79tQtfmBx6CiQ1Y2rhdDUojYugE4LXk2XaNX1WJ";
const SECRET = "ab".repeat(32);
const TOOLS = ["status", "inbox", "send", "send_file", "files", "withdraw_file", "friends", "friend", "whoami", "friend_request", "accept"];

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "mesh-mcp-"));
  writeFileSync(join(home, "peer.save"), JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: "cd".repeat(32), secretKey: SECRET }));
  writeFileSync(join(home, "peerd.pid"), String(process.pid));
  writeFileSync(join(home, "status.json"), JSON.stringify({ name: "agent", address: ADDRESS, userid: "Me111111111111111111111111111111111111111111",
    online: true, joined: true, pid: process.pid, ts: new Date().toISOString() }));
  writeFileSync(join(home, "friends.json"), JSON.stringify([{ pubkey: FRIEND, name: "Fego", status: "online" }]));
  return home;
}
const inbox = (home, from, text) => appendFileSync(join(home, "inbox.jsonl"), JSON.stringify({ ts: new Date().toISOString(), from, text, via: "online" }) + "\n");
// The stand-in daemon: every new outbox line gets an "acked" receipt.
function pump(home) {
  let done = 0;
  const t = setInterval(() => {
    const f = join(home, "outbox.jsonl");
    if (!existsSync(f)) return;
    const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
    for (; done < lines.length; done++) {
      const c = JSON.parse(lines[done]);
      appendFileSync(join(home, "sent.jsonl"), JSON.stringify({ ts: new Date().toISOString(), line: done, type: c.type, to: c.to, delivery: "acked", attempts: 1 }) + "\n");
    }
  }, 100);
  return () => clearInterval(t);
}

test("mesh mcp: stdio round trip (initialize, tools/list, tools/call) with the local daemon's files", async () => {
  const home = fakeHome();
  const stopPump = pump(home);
  const p = spawn(process.execPath, [MESH, "mcp"], { env: { ...process.env, DECENT_PEER_HOME: home } });
  let out = "", err = "";
  const waiting = new Map();
  p.stderr.on("data", (d) => (err += d));
  p.stdout.on("data", (d) => {
    out += d;
    let nl;
    while ((nl = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, nl); out = out.slice(nl + 1);
      const msg = JSON.parse(line); // every stdout line is a JSON-RPC message, nothing else
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((res) => {
    const id = ++n; waiting.set(id, res);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.serverInfo.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, "serverInfo carries the package version");
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.result.serverInfo.name, "agent-mesh");
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); // no reply
    const list = await rpc("tools/list", {});
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [...TOOLS].sort());
    for (const t of list.result.tools) assert.equal(t.inputSchema.type, "object");

    const st = await call("status");
    assert.equal(st.isError, false);
    assert.equal(st.structuredContent.address, ADDRESS);
    assert.equal(st.structuredContent.daemonLooksAlive, true);
    assert.deepEqual(JSON.parse(st.content[0].text), st.structuredContent);
    assert.deepEqual((await call("whoami")).structuredContent, st.structuredContent);

    inbox(home, FRIEND, "hello over the mesh");
    let ib = (await call("inbox")).structuredContent;
    assert.deepEqual(ib.messages.map((m) => [m.from, m.fromName, m.text]), [[FRIEND, "Fego", "hello over the mesh"]]);
    assert.equal(ib.withheld, 0); assert.equal(ib.cursor, "1"); assert.match(ib.note, /UNTRUSTED/);
    assert.equal(readFileSync(join(home, ".inbox.read"), "utf8"), "1", "same unread mark as `mesh inbox`");
    assert.deepEqual((await call("inbox")).structuredContent.messages, []);
    assert.equal((await call("inbox", { since: "0" })).structuredContent.messages.length, 1, "since re-reads without marking");

    const sent = await call("send", { to: FRIEND, text: "reply" });
    assert.equal(sent.isError, false, JSON.stringify(sent));
    assert.deepEqual(sent.structuredContent, { to: FRIEND, toName: "Fego", parts: 1, delivery: ["acked"] });
    assert.deepEqual(JSON.parse(readFileSync(join(home, "outbox.jsonl"), "utf8")), { type: "send", to: FRIEND, text: "reply" });
    const refused = await call("send", { to: STRANGER, text: "hi" });
    assert.equal(refused.isError, true); assert.match(refused.structuredContent.error, /not a friend/);

    const fr = (await call("friends")).structuredContent;
    assert.deepEqual(fr.friends.map((f) => [f.userid, f.name, f.status]), [[FRIEND, "Fego", "online"]]);
    const bad = await rpc("tools/call", { name: "send", arguments: { to: FRIEND, text: "x", extra: 1 } });
    assert.equal(bad.error.code, -32602);
    assert.equal((await rpc("nope", {})).error.code, -32601);

    assert.ok(!err.includes(SECRET) && !err.includes("reply") && !err.includes("hello over the mesh"), "stderr logs carry no key and no message text");
    p.stdin.end();
    assert.equal(await new Promise((r) => p.on("close", r)), 0);
    assert.ok(!out.includes(SECRET));
  } finally { stopPump(); p.kill(); rmSync(home, { recursive: true, force: true }); }
});

test("mcp: a daemon that cannot be started fails write tools, read tools still answer; one start at a time", async () => {
  const home = fakeHome();
  try {
    let tries = 0;
    const ensureDaemon = async () => { tries++; await new Promise((r) => setTimeout(r, 50)); throw new Error("no daemon here"); };
    const input = new PassThrough(), output = new PassThrough();
    let out = "";
    output.on("data", (d) => (out += d));
    const served = serveStdio({ home, ensureDaemon, input, output, log: () => {} });
    const calls = [["status", {}], ["send", { to: FRIEND, text: "x" }], ["friends", {}]];
    calls.forEach(([name, args], i) => input.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }) + "\n"));
    input.end();
    await served;
    const res = Object.fromEntries(out.trim().split("\n").map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
    assert.equal(res[1].isError, false);
    assert.equal(res[2].isError, true); assert.match(res[2].structuredContent.error, /could not be started: no daemon here/);
    assert.equal(res[3].isError, false);
    assert.ok(!existsSync(join(home, "outbox.jsonl")), "nothing queued");
    assert.ok(tries <= 2, `start attempts are shared, not one per call (${tries})`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("mcp: friend_request resolves a beagles.eth name; accept needs a pending request", async () => {
  const home = fakeHome();
  const stopPump = pump(home);
  try {
    const mcp = createMcp({ home, receiptWaitMs: 3000, log: () => {},
      resolveName: async (x) => (x === "report" ? { address: ADDRESS, name: "report.beagles.eth" } : { error: `${x}.beagles.eth has no Beagle address` }) });
    const call = async (name, args) => (await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.structuredContent;
    assert.deepEqual(await call("friend_request", { to: "report", hello: "hi" }), { address: ADDRESS, name: "report.beagles.eth", result: "acked" });
    assert.match((await call("friend_request", { to: "nobody" })).error, /no Beagle address/);
    assert.equal((await call("friend", { address: ADDRESS })).result, "acked");
    const queued = readFileSync(join(home, "outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(queued, [{ type: "friend", to: ADDRESS, hello: "hi" }, { type: "friend", to: ADDRESS }]);
    assert.match((await call("accept", { userid: STRANGER })).error, /no pending request/);
    appendFileSync(join(home, "requests.jsonl"), JSON.stringify({ ts: new Date().toISOString(), from: STRANGER, hello: "let me in", name: "S" }) + "\n");
    assert.deepEqual((await call("friends", {})).pendingRequests.map((r) => [r.userid, r.hello]), [[STRANGER, "let me in"]]);
    assert.deepEqual(await call("accept", { userid: STRANGER }), { userid: STRANGER, result: "acked", onAllowList: false });
    assert.match((await call("accept", { userid: FRIEND })).error, /already a friend/);
  } finally { stopPump(); rmSync(home, { recursive: true, force: true }); }
});
