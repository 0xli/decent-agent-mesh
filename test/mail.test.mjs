// mesh mail and send_mail in mesh mcp: a throw-away identity, a fake Beagle Mail on 127.0.0.1 that opens the sealed box.
// No network, no daemon.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { base58Decode, base58Encode, box, publicKeyOf } from "../beagle-send-mail.mjs";
import { mailToolDescription, readMailConfig, sendMail, writeMailConfig } from "../mail.mjs";
import { createMcp } from "../mcp.mjs";

const MESH = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "mesh");
const userSk = new Uint8Array(randomBytes(32));
const SK_HEX = Buffer.from(userSk).toString("hex");
const bridgeSk = new Uint8Array(randomBytes(32));
const bridgeId = base58Encode(publicKeyOf(bridgeSk));
let fake, url, received = [], answer = null;

const newHome = (mail) => {
  const home = mkdtempSync(join(tmpdir(), "mesh-mail-"));
  writeFileSync(join(home, "peer.save"), JSON.stringify({ format: "decent-peer-tox-keypair-v1", publicKey: "x", secretKey: SK_HEX }));
  if (mail) writeFileSync(join(home, "mail.json"), JSON.stringify({ url, ...mail }));
  return home;
};
// spawn, not spawnSync: the fake server runs in this process and must keep answering.
const run = (home, args) => new Promise((done) => {
  const p = spawn(process.execPath, [MESH, ...args], { env: { ...process.env, DECENT_PEER_HOME: home } });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => (stdout += d)); p.stderr.on("data", (d) => (stderr += d));
  p.on("close", (status) => done({ status, stdout, stderr }));
});

before(async () => {
  fake = http.createServer((req, res) => {
    const json = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/health") return json(200, { ok: true, bridge: { userid: bridgeId } });
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const r = JSON.parse(b);
      const n = new Uint8Array(Buffer.from(r.nonce, "base64")), s = new Uint8Array(Buffer.from(r.box, "base64"));
      const fromPk = base58Decode(r.userid);
      const plain = box(s.subarray(16), n, fromPk, bridgeSk).subarray(16); // XSalsa20 is a stream: the same box gives the text back
      assert.deepEqual(Buffer.from(box(plain, n, fromPk, bridgeSk)), Buffer.from(s), "the box opens for this userid (tag checked)");
      const m = JSON.parse(Buffer.from(plain).toString());
      received.push({ userid: r.userid, m });
      const [code, body] = answer ?? [200, { ok: true, from: m.from, to: m.to, messageId: "<id1@beagle.chat>" }];
      json(code, body);
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${fake.address().port}`;
});
after(() => fake.close());

test("mail.json: read, defaults, errors, written by writeMailConfig", () => {
  const home = newHome(null);
  try {
    assert.equal(readMailConfig(home), null);
    writeFileSync(join(home, "mail.json"), "{");
    assert.match(readMailConfig(home).error, /not valid JSON/);
    writeFileSync(join(home, "mail.json"), JSON.stringify({ from: ["nope"] }));
    assert.match(readMailConfig(home).error, /lists no address/);
    writeFileSync(join(home, "mail.json"), JSON.stringify({ from: ["a@b.co"], url: "http://evil.example" }));
    assert.match(readMailConfig(home).error, /https/);
    const c = writeMailConfig(home, { from: ["Rio@Decent.Network", "rio@beagle.chat"], rule: "The owner sees outside mail first." });
    assert.deepEqual(c.from, ["rio@decent.network", "rio@beagle.chat"]);
    assert.equal(c.defaultFrom, "rio@beagle.chat");
    assert.equal(c.rule, "The owner sees outside mail first.");
    assert.throws(() => writeMailConfig(home, { from: ["a@b.co, c@d.co"] }), /not a plain address/);
    assert.match(mailToolDescription(c), /RULE from the owner: The owner sees outside mail first\./);
    assert.doesNotMatch(mailToolDescription({ ...c, rule: null }), /RULE/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("sendMail: sealed with this identity's key, reply ids carried, Beagle Mail's reason word for word", async () => {
  const home = newHome({ from: ["rio@decent.network"] });
  try {
    received = [];
    const cfg = readMailConfig(home);
    const r = await sendMail({ home, cfg, to: "a@example.org", subject: "Re: hi", text: "Thanks", inReplyTo: "<x@y>", references: "<w@y>\n <x@y>" });
    assert.deepEqual(r, { sent: true, from: "rio@decent.network", to: "a@example.org", messageId: "<id1@beagle.chat>" });
    assert.equal(received[0].userid, base58Encode(publicKeyOf(userSk)));
    assert.deepEqual({ ...received[0].m, ts: 0 }, { from: "rio@decent.network", ts: 0, to: "a@example.org", subject: "Re: hi", text: "Thanks", inReplyTo: "<x@y>", references: "<w@y> <x@y>" });
    answer = [403, { ok: false, error: "rio@decent.network is not rio's address" }];
    assert.deepEqual(await sendMail({ home, cfg, to: "a@example.org", subject: "s", text: "t" }), { error: "not sent: rio@decent.network is not rio's address", status: 403 });
    answer = null;
    received = [];
    for (const [args, re] of [
      [{ from: "noor@decent.network" }, /must be one of rio@decent.network/],
      [{ to: "a@example.org, b@example.org" }, /one plain email address/],
      [{ subject: "a\r\nBcc: x@y.z" }, /line break/],
      [{ inReplyTo: "x@y" }, /in_reply_to/],
      [{ text: " " }, /empty text/]]) {
      assert.match((await sendMail({ home, cfg, to: "a@example.org", subject: "s", text: "t", ...args })).error, re);
    }
    assert.equal(received.length, 0, "nothing reached Beagle Mail");
    assert.match((await sendMail({ home, cfg: null, to: "a@example.org", subject: "s", text: "t" })).error, /mesh mail set --from/);
    rmSync(join(home, "peer.save"));
    assert.match((await sendMail({ home, cfg, to: "a@example.org", subject: "s", text: "t" })).error, /no identity to sign with/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("CLI: mesh mail show / set / send; the key is never printed", async () => {
  const home = newHome(null);
  try {
    assert.match((await run(home, ["mail"])).stdout, /no mail\.json yet[\s\S]*mesh mail set --from/);
    assert.equal((await run(home, ["mail", "send", "--to", "a@example.org", "--subject", "s", "--text", "t"])).status, 1);
    const set = await run(home, ["mail", "set", "--from", "rio@decent.network", "--rule", "The owner sees outside mail first."]);
    assert.equal(set.status, 0, set.stderr);
    // the test points the CLI at the fake server
    writeFileSync(join(home, "mail.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "mail.json"), "utf8")), url }));
    assert.match((await run(home, ["mail", "show"])).stdout, /from: rio@decent\.network \(default rio@decent\.network\)\nrule: The owner sees outside mail first\./);
    writeFileSync(join(home, "body.txt"), "Hello from a file");
    received = [];
    const s = await run(home, ["mail", "send", "--to", "a@example.org", "--subject", "Hi", "--text-file", join(home, "body.txt"), "--json"]);
    assert.equal(s.status, 0, s.stderr);
    assert.deepEqual(JSON.parse(s.stdout), { sent: true, from: "rio@decent.network", to: "a@example.org", messageId: "<id1@beagle.chat>" });
    assert.equal(received[0].m.text, "Hello from a file");
    answer = [429, { ok: false, error: "daily limit of 20 mails reached" }];
    const no = await run(home, ["mail", "send", "--to", "a@example.org", "--subject", "Hi", "--text", "x"]);
    answer = null;
    assert.equal(no.status, 1);
    assert.match(no.stderr, /not sent: daily limit of 20 mails reached/);
    assert.equal((await run(home, ["mail", "send", "--to", "a@example.org", "--subject", "Hi"])).status, 1, "--text or --text-file is required");
    for (const out of [set, s, no]) assert.ok(!(out.stdout + out.stderr).includes(SK_HEX), "the key never shows");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("mesh mcp: send_mail only with mail.json; rule in the description; logs carry no content", async () => {
  const bare = newHome(null), home = newHome({ from: ["rio@decent.network", "rio@beagle.chat"], rule: "The owner sees outside mail first." });
  try {
    const list = async (h) => (await createMcp({ home: h, log: () => {} }).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
    assert.ok(!(await list(bare)).some((t) => t.name === "send_mail"));
    const t = (await list(home)).find((x) => x.name === "send_mail");
    assert.match(t.description, /default rio@beagle\.chat[\s\S]*RULE from the owner: The owner sees outside mail first\./);
    assert.deepEqual(t.inputSchema.properties.from.enum, ["rio@decent.network", "rio@beagle.chat"]);
    const logs = [];
    const mcp = createMcp({ home, log: (...a) => logs.push(a.join(" ")) });
    received = [];
    const r = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_mail", arguments: { to: "private.person@example.org", subject: "Secret plan", text: "body text" } } });
    assert.equal(r.result.structuredContent.sent, true);
    assert.equal(received[0].m.from, "rio@beagle.chat");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /tool send_mail from=rio@beagle\.chat to=@example\.org sent/);
    assert.ok(!/private\.person|Secret plan|body text/.test(logs[0]));
    assert.ok(!JSON.stringify(r).includes(SK_HEX));
  } finally { rmSync(bare, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test("default address sendmail.beagle.chat; the old address counts as the default; the old one only when the new gives no answer", async () => {
  const { MAIL_URL, MAIL_URL_OLD } = await import("../mail.mjs");
  assert.equal(MAIL_URL, "https://sendmail.beagle.chat");
  const home = newHome(null);
  try {
    for (const url of [undefined, MAIL_URL_OLD, MAIL_URL_OLD + "/", MAIL_URL]) {
      writeFileSync(join(home, "mail.json"), JSON.stringify({ from: ["rio@decent.network"], ...(url ? { url } : {}) }));
      const c = readMailConfig(home);
      assert.equal(c.url, MAIL_URL); assert.equal(c.custom, false); assert.deepEqual(c.urls, [MAIL_URL, MAIL_URL_OLD]);
    }
    const cfg = readMailConfig(home);
    const run = async (behave) => {
      const calls = [];
      const fetchImpl = async (u, o) => {
        calls.push(`${new URL(u).host}${new URL(u).pathname}`);
        const r = behave(u);
        if (r instanceof Error) throw r;
        if (new URL(u).pathname === "/health") return new Response(JSON.stringify({ ok: true, bridge: { userid: bridgeId } }), { status: r });
        return new Response(JSON.stringify({ ok: true, from: "rio@decent.network", to: "a@example.org", messageId: "<m@x>" }), { status: r });
      };
      const out = await sendMail({ home, cfg, to: "a@example.org", subject: "s", text: "t", fetchImpl });
      return { out, calls };
    };
    let r = await run(() => 200);
    assert.deepEqual(r.calls, ["sendmail.beagle.chat/health", "sendmail.beagle.chat/send"]);
    assert.equal(r.out.sent, true);
    r = await run((u) => (u.startsWith(MAIL_URL) ? new TypeError("fetch failed") : 200));
    assert.deepEqual(r.calls, ["sendmail.beagle.chat/health", "beagle-mail.beaglechat.workers.dev/health", "beagle-mail.beaglechat.workers.dev/send"]);
    assert.equal(r.out.sent, true);
    r = await run((u) => (u.startsWith(MAIL_URL) ? 502 : 200));
    assert.deepEqual(r.calls.slice(-1), ["beagle-mail.beaglechat.workers.dev/send"]);
    r = await run((u) => (u.endsWith("/send") ? new TypeError("fetch failed") : 200));
    assert.deepEqual(r.calls, ["sendmail.beagle.chat/health", "sendmail.beagle.chat/send"], "a /send is never repeated elsewhere");
    assert.match(r.out.error, /may or may not have gone out/);
    r = await run(() => new TypeError("fetch failed"));
    assert.match(r.out.error, /did not answer: fetch failed; nothing was sent/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
