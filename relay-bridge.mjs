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
// The peer library opens relay sockets with node:net connect(). install()
// replaces net.connect / net.createConnection for the relay host:port pairs it
// is given (and only those) with a WebSocket-backed socket, then syncs the ESM
// bindings so the library's `import { connect } from "node:net"` sees it.
// Nothing in the peer library or the wire protocol changes.
//
// Needs a global WebSocket (Node 22+).
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";

export const DEFAULT_BRIDGES = ["wss://bridge.beagle.chat/relay-ws", "wss://im.beagle.chat/relay-ws"];
const SEND_HIGH_WATER = 64 * 1024; // hold write callbacks while the WebSocket has this much unsent

export const hasWebSocket = () => typeof globalThis.WebSocket === "function";
const urlFor = (bridge, host, port) => `${bridge}?host=${encodeURIComponent(host)}&port=${port}`;

// A net.Socket stand-in: emits connect / data / error / close, has write,
// destroy and writableLength. "connect" fires on the bridge's {"t":"connect"},
// which means the bridge's TCP connection to the relay is up.
class BridgeSocket extends Duplex {
  #bridges; #host; #port; #ws = null; #i = 0; #up = false;
  constructor(bridges, host, port) {
    super();
    this.#bridges = bridges; this.#host = host; this.#port = port;
    this.remoteAddress = host; this.remotePort = port;
    this.#open();
  }
  #open() {
    const ws = new WebSocket(urlFor(this.#bridges[this.#i], this.#host, this.#port));
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") { this.push(Buffer.from(ev.data)); return; }
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === "connect" && !this.#up) { this.#up = true; this.emit("connect"); }
      else if (msg.t === "error") this.destroy(new Error(`bridge: ${msg.m || "relay connection failed"}`));
    };
    ws.onerror = () => {}; // onclose follows with the code
    ws.onclose = (ev) => {
      if (this.destroyed) return;
      // Closed before the relay connection came up: this bridge is down, full
      // (1013) or refused the target (1008). Try the next bridge unless refused.
      if (!this.#up && ev.code !== 1008 && this.#i + 1 < this.#bridges.length) { this.#i++; this.#open(); return; }
      if (!this.#up) this.destroy(new Error(`bridge closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ""} before the relay connected`));
      else { this.push(null); this.destroy(); }
    };
  }
  _read() {}
  _write(chunk, _enc, cb) {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) { cb(new Error("bridge socket not open")); return; }
    ws.send(chunk);
    // Report the WebSocket's own queue as ours, so the relay client's
    // stall/drop logic (writableLength) still sees a congested link.
    const wait = () => (this.destroyed || ws.bufferedAmount < SEND_HIGH_WATER ? cb() : setTimeout(wait, 20));
    wait();
  }
  _destroy(err, cb) {
    try { this.#ws?.close(); } catch {}
    cb(err);
  }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }
}

// Does the bridge reach this relay? Resolves true on {"t":"connect"}.
export function probeViaBridge(bridge, host, port, ms = 6000) {
  return new Promise((res) => {
    let ws;
    const done = (ok) => { clearTimeout(t); try { ws?.close(); } catch {} res(ok); };
    const t = setTimeout(() => done(false), ms);
    try { ws = new WebSocket(urlFor(bridge, host, port)); } catch { done(false); return; }
    ws.onmessage = (ev) => { if (typeof ev.data === "string" && /"t"\s*:\s*"connect"/.test(ev.data)) done(true); };
    ws.onclose = () => done(false);
    ws.onerror = () => {};
  });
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
