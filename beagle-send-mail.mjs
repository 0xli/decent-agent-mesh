#!/usr/bin/env node
// beagle-send-mail — send one mail through beagle-mail with your own Beagle identity. One file, Node 18+, no packages.
//
//   node beagle-send-mail.mjs --from rio@decent.network --to someone@example.com \
//     --subject "Hello" --text-file body.txt [--in-reply-to "<id@host>"] [--references "<a@host> <id@host>"]
//
//   --from      an address listed for your beagles.eth name (rio@decent.network); or leave it out and give
//               --name rio to send as rio@mail.beagle.chat
//   --identity  your identity file (default ~/.decent-peer/peer.save). It is read here and never sent or printed:
//               only the public userid and a sealed box leave this machine.
//   --text      the text inline instead of --text-file
//   --url       default https://sendmail.beagle.chat
//
// The request is sealed with your secret key (nacl.box, X25519 + XSalsa20-Poly1305) to the service's public key,
// so it opens only as coming from your userid; the service sends only if that userid owns the name the address
// belongs to. The call is described in the Beagle mail guide (send-mail.en.md).
import { createPrivateKey, createPublicKey, diffieHellman, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// ---- base58 (Bitcoin alphabet; a Carrier userid is the public key in base58) ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
export function base58Decode(s) {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("not base58");
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}

// ---- X25519 through node:crypto ----
const PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI = Buffer.from("302a300506032b656e032100", "hex");
const privKey = (sk) => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(sk)]), format: "der", type: "pkcs8" });
export function publicKeyOf(sk) {
  return new Uint8Array(createPublicKey(privKey(sk)).export({ format: "der", type: "spki" }).subarray(-32));
}
function x25519(sk, pk) {
  const pub = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(pk)]), format: "der", type: "spki" });
  return new Uint8Array(diffieHellman({ privateKey: privKey(sk), publicKey: pub }));
}

// ---- Salsa20 / HSalsa20 / XSalsa20-Poly1305, as nacl.box ----
const SIGMA = new TextEncoder().encode("expand 32-byte k");
const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
function core(key, inp, hsalsa) {
  const j = [u32(SIGMA, 0), u32(key, 0), u32(key, 4), u32(key, 8), u32(key, 12), u32(SIGMA, 4), u32(inp, 0), u32(inp, 4),
    u32(inp, 8), u32(inp, 12), u32(SIGMA, 8), u32(key, 16), u32(key, 20), u32(key, 24), u32(key, 28), u32(SIGMA, 12)];
  const x = j.slice();
  const R = (a, b) => ((a << b) | (a >>> (32 - b))) >>> 0;
  const qr = (a, b, c, d) => {
    x[b] ^= R((x[a] + x[d]) >>> 0, 7); x[c] ^= R((x[b] + x[a]) >>> 0, 9);
    x[d] ^= R((x[c] + x[b]) >>> 0, 13); x[a] ^= R((x[d] + x[c]) >>> 0, 18);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(5, 9, 13, 1); qr(10, 14, 2, 6); qr(15, 3, 7, 11);
    qr(0, 1, 2, 3); qr(5, 6, 7, 4); qr(10, 11, 8, 9); qr(15, 12, 13, 14);
  }
  const words = hsalsa ? [0, 5, 10, 15, 6, 7, 8, 9].map((i) => x[i] >>> 0) : x.map((v, i) => (v + j[i]) >>> 0);
  const out = new Uint8Array(words.length * 4);
  words.forEach((w, i) => { out[4 * i] = w; out[4 * i + 1] = w >>> 8; out[4 * i + 2] = w >>> 16; out[4 * i + 3] = w >>> 24; });
  return out;
}
const hsalsa20 = (key, n16) => core(key, n16, true);
function xsalsa20Stream(key, nonce24, len) {
  const sub = hsalsa20(key, nonce24.subarray(0, 16));
  const out = new Uint8Array(len);
  const inp = new Uint8Array(16);
  inp.set(nonce24.subarray(16, 24), 0);
  for (let off = 0, ctr = 0n; off < len; off += 64, ctr++) {
    for (let i = 0; i < 8; i++) inp[8 + i] = Number((ctr >> BigInt(8 * i)) & 255n);
    const block = core(sub, inp, false);
    out.set(block.subarray(0, Math.min(64, len - off)), off);
  }
  return out;
}
const le = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) + BigInt(b[i]); return n; };
function poly1305(msg, key) {
  const p = (1n << 130n) - 5n;
  const r = le(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = le(key.subarray(16, 32));
  let acc = 0n;
  for (let i = 0; i < msg.length; i += 16) {
    const blk = msg.subarray(i, i + 16);
    acc = ((acc + le(blk) + (1n << BigInt(8 * blk.length))) * r) % p;
  }
  acc = (acc + s) & ((1n << 128n) - 1n);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) { out[i] = Number(acc & 255n); acc >>= 8n; }
  return out;
}
/** nacl.box(msg, nonce, theirPublicKey, mySecretKey): 16-byte tag, then the ciphertext. */
export function box(msg, nonce, theirPk, mySk) {
  const k = hsalsa20(x25519(mySk, theirPk), new Uint8Array(16));
  const ks = xsalsa20Stream(k, nonce, 32 + msg.length);
  const c = msg.map((b, i) => b ^ ks[32 + i]);
  const out = new Uint8Array(16 + c.length);
  out.set(poly1305(c, ks.subarray(0, 32)), 0);
  out.set(c, 16);
  return out;
}

/** { userid, nonce, box } for POST /send. */
export function sealRequest(secretKey, bridgeUserid, message) {
  const nonce = new Uint8Array(randomBytes(24));
  const sealed = box(new TextEncoder().encode(JSON.stringify(message)), nonce, base58Decode(bridgeUserid), secretKey);
  return { userid: base58Encode(publicKeyOf(secretKey)), nonce: Buffer.from(nonce).toString("base64"), box: Buffer.from(sealed).toString("base64") };
}

/** The 32-byte secret key from an identity file: peer.save ({secretKey: hex or base58}) or a bare base58/hex line. */
export function readIdentity(path) {
  const raw = readFileSync(path, "utf8").trim();
  let v = raw;
  try { const j = JSON.parse(raw); v = j.secretKey ?? j.secret_key ?? ""; } catch { /* a bare key */ }
  const sk = /^[0-9a-fA-F]{64}$/.test(v) ? Uint8Array.from(Buffer.from(v, "hex")) : base58Decode(v);
  if (sk.length !== 32) throw new Error(`${path}: no 32-byte secret key found`);
  return sk;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected ${a}`);
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${a} needs a value`);
    args[a.slice(2)] = v;
    i++;
  }
  return args;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const known = ["from", "name", "to", "subject", "text", "text-file", "in-reply-to", "references", "identity", "url"];
  const unknown = Object.keys(args).filter((k) => !known.includes(k));
  if (unknown.length || !(args.from || args.name) || !args.to || !args.subject || !(args.text || args["text-file"])) {
    console.error(`${unknown.length ? `unknown: --${unknown.join(", --")}\n` : ""}need --from (or --name) --to --subject --text-file (or --text); see the top of this file`);
    process.exit(2);
  }
  const url = (args.url ?? "https://sendmail.beagle.chat").replace(/\/$/, "");
  const sk = readIdentity(args.identity ?? join(homedir(), ".decent-peer", "peer.save"));
  const text = args.text ?? readFileSync(args["text-file"], "utf8");
  const health = await (await fetch(`${url}/health`)).json();
  const message = {
    ...(args.name ? { name: args.name } : {}), ...(args.from ? { from: args.from } : {}),
    ts: Date.now(), to: args.to, subject: args.subject, text,
    ...(args["in-reply-to"] ? { inReplyTo: args["in-reply-to"] } : {}),
    ...(args.references ? { references: args.references } : {}),
  };
  const body = sealRequest(sk, health.bridge.userid, message);
  console.error(`sending as userid ${body.userid}`);
  const res = await fetch(`${url}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  console.log(res.status, await res.text());
  process.exit(res.ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
