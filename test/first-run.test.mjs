// mesh mcp in a home with no identity: nothing is made or started until the user says yes (setup tool or the
// client's elicitation form). --no-daemon: tools that need the daemon say so. A fake start, no network, no identity.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMcp, serveStdio, setupQuestion } from "../mcp.mjs";

const call = (mcp, name, args = {}) => mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  .then((r) => r.result.structuredContent);
const init = (mcp, capabilities = {}) => mcp.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities } });
const listNames = async (mcp) => (await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools.map((t) => t.name);
function world() {
  const home = mkdtempSync(join(tmpdir(), "mesh-first-"));
  const w = { home, made: false, starts: 0 };
  w.needsSetup = () => !w.made;
  w.ensureDaemon = async () => { w.starts++; w.made = true; };
  return w;
}

test("empty home: setup offered, every other tool answers setup_needed and nothing starts until confirm: true", async () => {
  const w = world();
  try {
    const mcp = createMcp({ home: w.home, needsSetup: w.needsSetup, ensureDaemon: w.ensureDaemon, log: () => {} });
    await init(mcp);
    assert.ok((await listNames(mcp)).includes("setup"));
    const who = await call(mcp, "whoami");
    assert.equal(who.setup_needed, true);
    assert.equal(who.home, w.home);
    assert.ok(who.says.startsWith(setupQuestion(w.home)));
    assert.match(who.says, /keeps running after this chat[\s\S]*mesh stop[\s\S]*Only if they say yes, call `setup` with confirm: true/);
    assert.equal((await call(mcp, "send", { to: "x", text: "hi" })).setup_needed, true);
    assert.equal((await call(mcp, "setup", {})).setup_needed, true);
    assert.equal((await call(mcp, "setup", { confirm: false })).setup_needed, true);
    assert.equal(w.starts, 0, "nothing started without a yes");
    const done = await call(mcp, "setup", { confirm: true });
    assert.equal(done.set_up, true);
    assert.equal(w.starts, 1);
    assert.equal((await call(mcp, "setup", { confirm: true })).says, "This computer already has its Beagle identity.");
    assert.equal((await call(mcp, "whoami")).setup_needed, undefined, "after the yes the tools work as before");
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("empty home, client with elicitation: one yes/no form; no = nothing made, yes = made and the call goes on", async () => {
  for (const [answer, made] of [[{ action: "decline" }, false], [{ action: "accept", content: { create: false } }, false],
    [{ action: "accept", content: { create: true } }, true]]) {
    const w = world();
    try {
      const asked = [];
      const clientRequest = async (method, params) => { asked.push({ method, params }); return answer; };
      const mcp = createMcp({ home: w.home, needsSetup: w.needsSetup, ensureDaemon: w.ensureDaemon, clientRequest, log: () => {} });
      await init(mcp, { elicitation: {} });
      const [a, b] = await Promise.all([call(mcp, "whoami"), call(mcp, "friends")]);
      assert.equal(asked.length, made ? 1 : 1, "asked once for both calls");
      assert.equal(asked[0].method, "elicitation/create");
      assert.equal(asked[0].params.message, setupQuestion(w.home));
      assert.equal(w.made, made);
      if (made) { assert.equal(a.setup_needed, undefined); assert.equal(b.setup_needed, undefined); }
      else { assert.equal(a.setup_needed, true); assert.match(a.says, /The user said no/); }
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("a client without elicitation is never sent a request; an identity already here: no setup tool", async () => {
  const w = world();
  try {
    let sent = 0;
    const mcp = createMcp({ home: w.home, needsSetup: w.needsSetup, ensureDaemon: w.ensureDaemon, clientRequest: async () => { sent++; }, log: () => {} });
    await init(mcp, {});
    assert.equal((await call(mcp, "whoami")).setup_needed, true);
    assert.equal(sent, 0);
    w.made = true;
    const again = createMcp({ home: w.home, needsSetup: w.needsSetup, ensureDaemon: w.ensureDaemon, log: () => {} });
    assert.ok(!(await listNames(again)).includes("setup"));
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("serveStdio: empty home starts nothing at connect; with an identity it starts at once; the form goes over stdio", async () => {
  const run = async (w, script) => {
    const input = new PassThrough(), output = new PassThrough();
    const lines = [];
    output.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean).map((l) => JSON.parse(l))));
    const served = serveStdio({ home: w.home, needsSetup: w.needsSetup, ensureDaemon: w.ensureDaemon, input, output, log: () => {} });
    const tick = () => new Promise((r) => setTimeout(r, 30));
    await script(input, lines, tick);
    input.end();
    await served;
    return lines;
  };
  const empty = world();
  const lines = await run(empty, async (input, lines, tick) => {
    await tick();
    assert.equal(empty.starts, 0, "no start at connect in an empty home");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }) + "\n");
    await tick();
    const ask = lines.find((m) => m.method === "elicitation/create");
    assert.ok(ask, "the question went to the client");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { action: "accept", content: { create: true } } }) + "\n");
    await tick();
  });
  assert.equal(empty.starts, 1);
  assert.ok(lines.some((m) => m.id === 2 && m.result));
  rmSync(empty.home, { recursive: true, force: true });
  const known = world(); known.made = true;
  await run(known, async (input, lines, tick) => { await tick(); assert.equal(known.starts, 1, "started at connect, as before"); });
  rmSync(known.home, { recursive: true, force: true });
});

test("--no-daemon: tools that need the daemon say to run mesh start; nothing is started", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-nod-"));
  try {
    const mcp = createMcp({ home, daemonRunning: () => false, log: () => {} });
    const r = await call(mcp, "send", { to: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", text: "hi" });
    assert.match(r.error, /--no-daemon[\s\S]*mesh start/);
    assert.ok(!(await listNames(mcp)).includes("setup"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
