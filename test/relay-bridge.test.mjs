// relay-bridge.mjs, no network: which transport a bridge socket picks, and the
// HTTPS long-poll transport's byte stream. A fake bridge in this process speaks
// a minimal WebSocket (handshake + small frames) and /relay with the same
// offset rules as decentlan-bridge http-relay.mjs; the "relay" is a TCP echo.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { connectViaBridge, httpBaseFor, probeViaBridge, resetTransports, transportFor } from "../relay-bridge.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let RELAY_PORT, relay, bridge, BASE;

// What the fake bridge does with WebSocket upgrades: "502" (a proxy that blocks
// them), "ok" (pipe to the relay) or "refuse" (upgrade, then close 1008).
const cfg = { ws: "502", https: true, dropFirstPostAnswer: false };
const seen = { upgrades: 0, opens: 0, posts: 0, polls: 0, deletes: 0 };

relay = createTcp((s) => { s.on("error", () => {}); s.pipe(s); });

// --- minimal WebSocket server side (RFC 6455), enough for small frames ---
const frame = (op, payload) => {
  const p = Buffer.from(payload);
  const head = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : Buffer.from([0x80 | op, 126, p.length >> 8, p.length & 255]);
  return Buffer.concat([head, p]);
};
function wsPipe(sock, host, port) {
  {
    const up = connect(port, host, () => sock.write(frame(1, JSON.stringify({ t: "connect" }))));
    up.on("data", (d) => sock.write(frame(2, d)));
    up.on("error", () => sock.destroy()); up.on("close", () => sock.destroy());
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 6) {
        const op = buf[0] & 15; let len = buf[1] & 127, off = 2;
        if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]);
        buf = buf.subarray(off + 4 + len);
        if (op === 2) up.write(data);
        if (op === 8) { up.destroy(); sock.destroy(); return; }
      }
    });
    sock.on("close", () => up.destroy()); sock.on("error", () => up.destroy());
  }
}

// --- fake /relay (same offset rules as the real bridge) ---
const sessions = new Map();
async function body(req) { const parts = []; for await (const d of req) parts.push(d); return Buffer.concat(parts); }
function json(res, code, o) { const b = Buffer.from(JSON.stringify(o)); res.writeHead(code, { "content-type": "application/json", "content-length": b.length }); res.end(b); }
function flush(s) {
  if (!s.poll || (!s.q.length && !s.ended)) return;
  const res = s.poll; s.poll = null; clearTimeout(s.timer);
  if (!s.q.length) { json(res, 410, { ok: false, error: "tcp closed" }); return; }
  const out = Buffer.from(s.q); res.writeHead(200, { "content-length": out.length }); res.end(out);
}
const httpHandler = async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (!cfg.https || !url.pathname.startsWith("/relay")) { res.writeHead(404, { "content-length": 9 }); res.end("not found"); return; }
  if (url.pathname === "/relay" && req.method === "POST") {
    seen.opens++;
    if (Number(url.searchParams.get("port")) !== RELAY_PORT) return json(res, 403, { ok: false, error: "upstream not allowed" });
    const tcp = connect(RELAY_PORT, "127.0.0.1");
    await new Promise((r) => tcp.once("connect", r));
    const id = randomBytes(24).toString("base64url");
    const s = { tcp, q: Buffer.alloc(0), base: 0, up: 0, poll: null, ended: false };
    tcp.on("data", (d) => { s.q = Buffer.concat([s.q, d]); setImmediate(() => flush(s)); });
    tcp.on("close", () => { s.ended = true; flush(s); });
    sessions.set(id, s);
    return json(res, 200, { ok: true, id });
  }
  const s = sessions.get(url.pathname.slice(7));
  if (!s) return json(res, 404, { ok: false, error: "no such session" });
  if (req.method === "DELETE") { seen.deletes++; s.tcp.destroy(); sessions.delete(url.pathname.slice(7)); res.writeHead(204); return res.end(); }
  if (req.method === "POST") {
    seen.posts++;
    const b = await body(req); const off = Number(url.searchParams.get("off"));
    if (off > s.up) return json(res, 409, { ok: false });
    const fresh = b.subarray(s.up - off); s.up += fresh.length; s.tcp.write(fresh);
    if (cfg.dropFirstPostAnswer) { cfg.dropFirstPostAnswer = false; req.socket.destroy(); return; }  // bytes went out, answer lost
    res.writeHead(204); return res.end();
  }
  seen.polls++;
  const since = Number(url.searchParams.get("since"));
  if (since > s.base + s.q.length || since < s.base) return json(res, 409, { ok: false });
  s.q = s.q.subarray(since - s.base); s.base = since;
  if (s.poll) { s.poll.writeHead(204); s.poll.end(); }
  s.poll = res; s.timer = setTimeout(() => { if (s.poll === res) { s.poll = null; res.writeHead(204); res.end(); } }, 2000);
  flush(s);
};

before(async () => {
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  RELAY_PORT = relay.address().port;
  bridge = createHttp(httpHandler);
  bridge.on("upgrade", (req, sock) => {
    seen.upgrades++;
    sock.on("error", () => {});
    if (cfg.ws === "502") { sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return; }
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (cfg.ws === "refuse") { sock.end(frame(8, Buffer.concat([Buffer.from([0x03, 0xf0]), Buffer.from("upstream not allowed")]))); return; }
    const url = new URL(req.url, "http://x");
    wsPipe(sock, url.searchParams.get("host"), Number(url.searchParams.get("port")));
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  BASE = `ws://127.0.0.1:${bridge.address().port}/relay-ws`;
});
after(() => { for (const s of sessions.values()) s.tcp.destroy(); bridge.closeAllConnections?.(); bridge.close(); relay.close(); });
beforeEach(() => { resetTransports(); Object.assign(cfg, { ws: "502", https: true, dropFirstPostAnswer: false }); for (const k in seen) seen[k] = 0; });

// Open a bridge socket, send `data`, read back as many bytes (the relay echoes).
async function roundTrip(bridges, data, { onConnect } = {}) {
  const s = connectViaBridge(bridges, "127.0.0.1", RELAY_PORT);
  const got = [];
  let n = 0;
  await new Promise((res, rej) => {
    s.once("error", rej);
    s.once("connect", () => { onConnect?.(s); s.write(data); });
    s.on("data", (d) => { got.push(d); n += d.length; if (n >= data.length) res(); });
  });
  const transport = s.transport;
  s.destroy();
  return { transport, echoed: Buffer.concat(got) };
}

test("httpBaseFor maps a WebSocket bridge to its /relay endpoint", () => {
  assert.equal(httpBaseFor("wss://bridge.beagle.chat/relay-ws"), "https://bridge.beagle.chat/relay");
  assert.equal(httpBaseFor("ws://127.0.0.1:9/relay-ws"), "http://127.0.0.1:9/relay");
  assert.equal(httpBaseFor("wss://x.example/"), "https://x.example/relay");
  assert.equal(httpBaseFor("https://x.example/relay/"), "https://x.example/relay");
});

test("WebSocket upgrade answered 502: the socket falls back to HTTPS", async () => {
  const data = randomBytes(5000);
  const r = await roundTrip([BASE], data);
  assert.equal(r.transport, "https");
  assert.ok(r.echoed.equals(data));
  assert.equal(seen.upgrades, 1);
  assert.equal(seen.opens, 1);
  // The next socket to this bridge skips the WebSocket attempt.
  assert.equal(transportFor(BASE), "https");
  const r2 = await roundTrip([BASE], Buffer.from("again"));
  assert.equal(r2.transport, "https");
  assert.equal(seen.upgrades, 1, "no second upgrade attempt");
  await sleep(100);
  assert.ok(seen.deletes >= 1, "destroy closes the session");
});

test("WebSocket works: it is used, HTTPS is not touched", async () => {
  cfg.ws = "ok";
  const r = await roundTrip([BASE], Buffer.from("over ws"));
  assert.equal(r.transport, "ws");
  assert.equal(r.echoed.toString(), "over ws");
  assert.equal(seen.opens, 0);
  assert.equal(transportFor(BASE), "ws");
});

test("WebSocket refused with 1008: no HTTPS attempt, the socket errors", async () => {
  cfg.ws = "refuse";
  const s = connectViaBridge([BASE], "127.0.0.1", RELAY_PORT);
  const err = await new Promise((r) => s.once("error", r));
  assert.match(err.message, /1008/);
  assert.equal(seen.opens, 0);
});

test("both transports blocked: error names both", async () => {
  cfg.https = false;
  const s = connectViaBridge([BASE], "127.0.0.1", RELAY_PORT);
  const err = await new Promise((r) => s.once("error", r));
  assert.match(err.message, /before the relay connected; bridge https 404/);
  assert.equal(transportFor(BASE), "ws", "not marked: HTTPS never worked");
});

test("HTTPS 403 (target not allowed): no further bridge", async () => {
  const s = connectViaBridge(["http://127.0.0.1:" + bridge.address().port + "/relay", BASE], "127.0.0.1", 1);
  const err = await new Promise((r) => s.once("error", r));
  assert.match(err.message, /403 upstream not allowed/);
  assert.equal(seen.opens, 1);
  assert.equal(seen.upgrades, 0);
});

test("a dead first bridge: the next one is tried, over HTTPS after its 502", async () => {
  const dead = createTcp(); await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const deadUrl = `ws://127.0.0.1:${dead.address().port}/relay-ws`; await new Promise((r) => dead.close(r));
  const r = await roundTrip([deadUrl, BASE], Buffer.from("second"));
  assert.equal(r.transport, "https");
  assert.equal(r.echoed.toString(), "second");
});

test("HTTPS: a lost POST answer is retried without duplicating bytes; large data keeps order", async () => {
  cfg.dropFirstPostAnswer = true;
  const data = Buffer.from(Array.from({ length: 600_000 }, (_, i) => i % 253));
  const r = await roundTrip([BASE], data);
  assert.equal(r.transport, "https");
  assert.equal(r.echoed.length, data.length);
  assert.ok(r.echoed.equals(data));
  assert.ok(seen.posts >= 4, `posts ${seen.posts}: the body was split at 256 KiB and one was repeated`);
});

test("probeViaBridge: 'https' when the upgrade fails, 'ws' when it works, false when refused", async () => {
  assert.equal(await probeViaBridge(BASE, "127.0.0.1", RELAY_PORT, 2000), "https");
  assert.equal(transportFor(BASE), "https");
  resetTransports(); cfg.ws = "ok";
  assert.equal(await probeViaBridge(BASE, "127.0.0.1", RELAY_PORT, 2000), "ws");
  resetTransports(); cfg.ws = "refuse";
  assert.equal(await probeViaBridge(BASE, "127.0.0.1", RELAY_PORT, 2000), false);
  resetTransports(); cfg.ws = "502"; cfg.https = false;
  assert.equal(await probeViaBridge(BASE, "127.0.0.1", RELAY_PORT, 2000), false);
});
