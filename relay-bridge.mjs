// Reach the Carrier TCP relays over HTTPS (port 443) through the public relay
// bridge, for hosts where outbound TCP to 33445/3389 is blocked (feedback #79).
//
// The bridge is the one the browser app already uses (wss://bridge.beagle.chat):
// it opens a TCP connection from its own host to an allow-listed bootstrap relay
// and copies bytes both ways. The relay handshake and everything after it are
// end-to-end encrypted, exactly as over raw TCP, so the bridge sees ciphertext,
// this host's IP and which relay it picked. This module speaks bridge protocol
// v0 (no hello): the bridge learns no identity.
//
// Where the host's proxy refuses WebSocket upgrades (a Gemini sandbox answered
// 502/404, 2026-12-18) the same pipe runs over plain HTTPS: POST /relay opens
// a session, POSTs carry bytes to the relay, a long-polled GET brings them
// back (decentlan-bridge http-relay.mjs). A socket tries the WebSocket first
// and falls back to HTTPS when the upgrade never happens; a bridge that needed
// the fallback is used over HTTPS directly for the next 10 minutes. Both are
// v0: no hello, no identity.
//
// The peer library opens relay sockets with node:net connect(). install()
// replaces net.connect / net.createConnection for the relay host:port pairs it
// is given (and only those) with a bridge-backed socket, then syncs the ESM
// bindings so the library's `import { connect } from "node:net"` sees it.
// Nothing in the peer library or the wire protocol changes.
//
// Needs a global WebSocket and fetch (Node 22+).
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";

export const DEFAULT_BRIDGES = ["wss://bridge.beagle.chat/relay-ws", "wss://im.beagle.chat/relay-ws"];
const SEND_HIGH_WATER = 64 * 1024; // hold write callbacks while the WebSocket has this much unsent

export const hasWebSocket = () => typeof globalThis.WebSocket === "function";
const urlFor = (bridge, host, port) => `${bridge}?host=${encodeURIComponent(host)}&port=${port}`;
const isHttp = (bridge) => /^https?:\/\//i.test(bridge);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const why = (e) => e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(e);

// The HTTPS endpoint of a bridge: wss://h/relay-ws -> https://h/relay. An
// https:// entry in the bridge list is used as given, over HTTPS only.
export function httpBaseFor(bridge) {
  if (isHttp(bridge)) return bridge.replace(/\/+$/, "");
  const u = new URL(bridge);
  u.protocol = u.protocol === "ws:" ? "http:" : "https:";
  u.pathname = u.pathname.replace(/\/relay-ws\/?$/, "/relay");
  if (!u.pathname.endsWith("/relay")) u.pathname = `${u.pathname.replace(/\/+$/, "")}/relay`;
  u.search = ""; u.hash = "";
  return u.toString();
}

// Bridges whose WebSocket did not upgrade but whose HTTPS endpoint worked:
// bridge -> time until which new sockets skip the WebSocket attempt.
const HTTPS_STICKY_MS = 10 * 60_000;
const httpsUntil = new Map();
const preferHttps = (bridge) => isHttp(bridge) || (httpsUntil.get(bridge) ?? 0) > Date.now();
const markHttps = (bridge) => { if (!isHttp(bridge)) httpsUntil.set(bridge, Date.now() + HTTPS_STICKY_MS); };
/** "https" if this process currently reaches `bridge` over plain HTTPS, else "ws". */
export const transportFor = (bridge) => (preferHttps(bridge) ? "https" : "ws");
/** Test hook: forget which bridges needed HTTPS. */
export const resetTransports = () => httpsUntil.clear();

const HTTP_MAX_BODY = 256 * 1024;   // the bridge's limit for one POST
const HTTP_OPEN_MS = 15_000;        // the bridge answers once its TCP connect is up (≤ 10 s)
const HTTP_POLL_MS = 35_000;        // the bridge holds a poll ≤ 20 s
const HTTP_RETRIES = 3;             // consecutive failed requests before the socket is given up

// One relay connection over plain HTTPS. Offsets make every request safe to
// repeat: the bridge skips bytes it already has and re-sends bytes we did not
// acknowledge, so a lost answer is just retried.
class HttpRelay {
  #base; #h; #id = null; #sent = 0; #recv = 0; #closed = false; #ac = new AbortController();
  constructor(base, h) { this.#base = base; this.#h = h; }
  #signal(ms) { return AbortSignal.any([this.#ac.signal, AbortSignal.timeout(ms)]); }
  async open(host, port) {
    let r, body;
    try {
      r = await fetch(urlFor(this.#base, host, port), { method: "POST", signal: this.#signal(HTTP_OPEN_MS) });
      body = await r.json().catch(() => ({}));
    } catch (e) {
      if (!this.#closed) this.#h.fail(new Error(`bridge https: ${why(e)}`), { before: true });
      return;
    }
    if (this.#closed) {   // destroyed while opening: close the session the bridge just made
      if (typeof body?.id === "string") fetch(`${this.#base}/${body.id}`, { method: "DELETE", signal: AbortSignal.timeout(5000) }).then((x) => x.arrayBuffer()).catch(() => {});
      return;
    }
    if (r.status !== 200 || typeof body.id !== "string") {
      this.#h.fail(new Error(`bridge https ${r.status}${body.error ? ` ${body.error}` : ""}`), { before: true, refused: r.status === 403 });
      return;
    }
    this.#id = body.id;
    this.#h.connect();
    this.#poll();
  }
  async #poll() {
    let errors = 0;
    while (!this.#closed) {
      let r, buf = null;
      try {
        r = await fetch(`${this.#base}/${this.#id}?since=${this.#recv}`, { signal: this.#signal(HTTP_POLL_MS) });
        if (r.status === 200) buf = Buffer.from(await r.arrayBuffer());
        else await r.arrayBuffer().catch(() => {});
      } catch (e) {
        if (this.#closed) return;
        if (++errors > HTTP_RETRIES) { this.#h.fail(new Error(`bridge https poll: ${why(e)}`)); return; }
        await sleep(300 * errors); continue;
      }
      if (this.#closed) return;
      if (r.status === 200) { errors = 0; this.#recv += buf.length; if (buf.length) this.#h.data(buf); continue; }
      if (r.status === 204) { errors = 0; continue; }
      if (r.status === 404 || r.status === 410) { this.#closed = true; this.#h.end(); return; }
      if (++errors > HTTP_RETRIES) { this.#h.fail(new Error(`bridge https poll ${r.status}`)); return; }
      await sleep(300 * errors);
    }
  }
  // Called one at a time (the Duplex writes serially), so the bridge sees the
  // bodies in order and `off` always names the next byte it expects.
  async send(buf) {
    for (let i = 0; i < buf.length; i += HTTP_MAX_BODY) {
      const part = buf.subarray(i, i + HTTP_MAX_BODY);
      for (let errors = 0; ;) {
        if (this.#closed) throw new Error("bridge socket closed");
        let r;
        try {
          r = await fetch(`${this.#base}/${this.#id}?off=${this.#sent}`, {
            method: "POST", body: part, headers: { "content-type": "application/octet-stream" }, signal: this.#signal(HTTP_POLL_MS),
          });
          await r.arrayBuffer().catch(() => {});
        } catch (e) {
          if (this.#closed) throw new Error("bridge socket closed");
          if (++errors > HTTP_RETRIES) throw new Error(`bridge https send: ${why(e)}`);
          await sleep(300 * errors); continue;
        }
        if (r.status === 204) { this.#sent += part.length; break; }
        if (r.status >= 500 && ++errors <= HTTP_RETRIES) { await sleep(300 * errors); continue; }
        throw new Error(`bridge https send ${r.status}`);
      }
    }
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#ac.abort();
    if (this.#id) fetch(`${this.#base}/${this.#id}`, { method: "DELETE", signal: AbortSignal.timeout(5000) }).then((r) => r.arrayBuffer()).catch(() => {});
  }
}

// A net.Socket stand-in: emits connect / data / error / close, has write,
// destroy and writableLength. "connect" fires on the bridge's {"t":"connect"}
// (WebSocket) or on the session id (HTTPS); both mean the bridge's TCP
// connection to the relay is up.
class BridgeSocket extends Duplex {
  #bridges; #host; #port; #ws = null; #http = null; #i = 0; #up = false;
  constructor(bridges, host, port) {
    super();
    this.#bridges = bridges; this.#host = host; this.#port = port;
    this.remoteAddress = host; this.remotePort = port;
    this.#open();
  }
  /** "ws" or "https" once connected; null before. */
  get transport() { return !this.#up ? null : this.#http ? "https" : "ws"; }
  #next(err) {
    if (this.destroyed) return;
    if (this.#i + 1 < this.#bridges.length) { this.#i++; this.#open(); return; }
    this.destroy(err);
  }
  #open() {
    const bridge = this.#bridges[this.#i];
    if (preferHttps(bridge) || !hasWebSocket()) { this.#openHttp(bridge); return; }
    let ws;
    try { ws = new WebSocket(urlFor(bridge, this.#host, this.#port)); }
    catch (e) { this.#openHttp(bridge, e); return; }
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    let upgraded = false;
    ws.onopen = () => { upgraded = true; };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") { this.push(Buffer.from(ev.data)); return; }
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === "connect" && !this.#up) { this.#up = true; this.emit("connect"); }
      else if (msg.t === "error") this.destroy(new Error(`bridge: ${msg.m || "relay connection failed"}`));
    };
    ws.onerror = () => {}; // onclose follows with the code
    ws.onclose = (ev) => {
      if (this.destroyed || this.#ws !== ws) return;
      if (this.#up) { this.push(null); this.destroy(); return; }
      this.#ws = null;
      const err = new Error(`bridge closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ""} before the relay connected`);
      // Refused the target (1008): no other bridge or transport will take it.
      if (ev.code === 1008) { this.destroy(err); return; }
      // The upgrade never happened (non-101, network error): a proxy may block
      // WebSockets but pass plain HTTPS. Try the same bridge over HTTPS.
      if (!upgraded) { this.#openHttp(bridge, err); return; }
      // Upgraded, then closed before connect: this bridge is full (1013) or down.
      this.#next(err);
    };
  }
  #openHttp(bridge, wsErr) {
    const http = new HttpRelay(httpBaseFor(bridge), {
      connect: () => {
        if (this.destroyed || this.#http !== http) return;
        this.#up = true;
        if (wsErr) markHttps(bridge);
        this.emit("connect");
      },
      data: (buf) => { if (!this.destroyed && this.#http === http) this.push(buf); },
      end: () => { if (!this.destroyed && this.#http === http) { this.push(null); this.destroy(); } },
      fail: (err, o = {}) => {
        if (this.destroyed || this.#http !== http) return;
        if (!o.before) { this.destroy(err); return; }
        this.#http = null;
        const e = wsErr ? new Error(`${wsErr.message}; ${err.message}`) : err;
        if (o.refused) this.destroy(e); else this.#next(e);
      },
    });
    this.#http = http;
    http.open(this.#host, this.#port);
  }
  _read() {}
  _write(chunk, _enc, cb) { this.#send([chunk], cb); }
  _writev(chunks, cb) { this.#send(chunks.map((c) => c.chunk), cb); }
  #send(bufs, cb) {
    if (this.#http && this.#up) {
      // The callback waits for the bridge's answer, so unacknowledged bytes
      // count in writableLength, as the WebSocket's queue does below.
      this.#http.send(bufs.length === 1 ? bufs[0] : Buffer.concat(bufs)).then(() => cb(), cb);
      return;
    }
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) { cb(new Error("bridge socket not open")); return; }
    for (const b of bufs) ws.send(b);
    // Report the WebSocket's own queue as ours, so the relay client's
    // stall/drop logic (writableLength) still sees a congested link.
    const wait = () => (this.destroyed || ws.bufferedAmount < SEND_HIGH_WATER ? cb() : setTimeout(wait, 20));
    wait();
  }
  _destroy(err, cb) {
    try { this.#ws?.close(); } catch {}
    this.#http?.close();
    cb(err);
  }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }
}

// The bridge's WebSocket to this relay: "ok" on {"t":"connect"}; "no-upgrade"
// when the upgrade never happened (what the HTTPS fallback gets around);
// "closed" when it upgraded and then closed or timed out.
function probeWs(bridge, host, port, ms) {
  return new Promise((res) => {
    let ws, upgraded = false;
    const done = (ok) => { clearTimeout(t); try { ws?.close(); } catch {} res(ok ? "ok" : upgraded ? "closed" : "no-upgrade"); };
    const t = setTimeout(() => done(false), ms);
    try { ws = new WebSocket(urlFor(bridge, host, port)); } catch { done(false); return; }
    ws.onopen = () => { upgraded = true; };
    ws.onmessage = (ev) => { if (typeof ev.data === "string" && /"t"\s*:\s*"connect"/.test(ev.data)) done(true); };
    ws.onclose = () => done(false);
    ws.onerror = () => {};
  });
}

// Does the bridge's HTTPS endpoint reach this relay? Opens a session and closes it.
export async function probeHttps(bridge, host, port, ms = 12000) {
  try {
    const base = httpBaseFor(bridge);
    const r = await fetch(urlFor(base, host, port), { method: "POST", signal: AbortSignal.timeout(ms) });
    const body = await r.json().catch(() => ({}));
    if (r.status !== 200 || typeof body.id !== "string") return false;
    fetch(`${base}/${body.id}`, { method: "DELETE", signal: AbortSignal.timeout(5000) }).then((x) => x.arrayBuffer()).catch(() => {});
    return true;
  } catch { return false; }
}

// Does the bridge reach this relay? "ws" over the WebSocket, "https" over plain
// HTTPS (tried when the WebSocket upgrade never happened, or first for a bridge
// already on HTTPS), false if neither. A bridge reached only over HTTPS is
// marked, so the sockets install() makes go there directly.
export async function probeViaBridge(bridge, host, port, ms = 6000) {
  if (!preferHttps(bridge)) {
    const ws = hasWebSocket() ? await probeWs(bridge, host, port, ms) : "no-upgrade";
    if (ws === "ok") return "ws";
    if (ws !== "no-upgrade") return false;
  }
  if (!(await probeHttps(bridge, host, port, ms * 2))) return false;
  markHttps(bridge);
  return "https";
}

// Route connections to these relays ("host:port") through the bridges.
// The hook is per process (net.connect is), so it is put in once; a later call
// adds its relays with its own bridge list. A relay already routed keeps the
// bridges it was given first. Several identities in one process (host.mjs)
// each call this with their own relays; one identity calls it once, as before.
const routes = new Map(); // "host:port" -> bridges
let hooked = false;
export function install(bridges, relays) {
  for (const r of relays) if (!routes.has(r)) routes.set(r, bridges);
  if (hooked) return;
  hooked = true;
  const orig = { connect: net.connect, createConnection: net.createConnection };
  const wrap = (fn) => function (...args) {
    const o = typeof args[0] === "object" && args[0] !== null ? args[0] : { port: args[0], host: typeof args[1] === "string" ? args[1] : "localhost" };
    const key = `${o.host}:${Number(o.port)}`;
    const via = !o.path && routes.get(key);
    if (via) {
      const s = new BridgeSocket(via, o.host, Number(o.port));
      const cb = args.find((a) => typeof a === "function");
      if (cb) s.once("connect", cb);
      return s;
    }
    return fn.apply(this, args);
  };
  net.connect = wrap(orig.connect);
  net.createConnection = wrap(orig.createConnection);
  syncBuiltinESMExports();
}

/** Test hook: a bridge socket to host:port without the net.connect hook. */
export const connectViaBridge = (bridges, host, port) => new BridgeSocket(bridges, host, port);
