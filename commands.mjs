// commands.mjs — the daemon features that lived only in the hand-kept skill copy of
// peerd (~/.claude/skills/agent-mesh/peerd.mjs, 0.1.0), ported so that copy can retire:
//
//   outbox commands  {"type":"file","to":"<userid>","path":"/abs/file","name":"optional"}
//                    {"type":"inline-file","to":"<userid>","path":"/abs/file","name":"optional","fileType":"audio|image|text|unknown"}
//                    {"type":"diag","to":"<userid>"} or {"type":"diag","ids":["<userid>",…]}  -> diag.json
//                    {"type":"notify","to":"<userid>","text":"…"}  one APNs/FCM banner via the push gateway
//   received files   inline (iOS/Android) and transfers (JS peers) -> <home>/downloads/ + an inbox line;
//                    also a picture a Beagle group relays as text ("Name: {"fileName":…,"data":"<base64>"}")
//   canary           MESH-CANARY-REQ <id> is answered at once; MESH-CANARY-ACK <id> goes to
//                    canary.jsonl. Neither ever reaches inbox.jsonl.
//
// All of it uses @decentnetwork/peer calls that exist already: no new packet, no wire change,
// no friend-rule change.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export const FILE_MAX = 50 * 1024 * 1024;
export const CANARY_REQ = "MESH-CANARY-REQ ";
export const CANARY_ACK = "MESH-CANARY-ACK ";

const now = () => new Date().toISOString();
const permanent = (message) => Object.assign(new Error(message), { permanent: true });

/** A friend whose request is not still pending (same rule as the hand copy). */
export const isFriend = (peer, id) =>
  peer.friends().some((f) => (f.pubkey === id || f.userid === id) && f.status !== "requested");

// Control characters (C0, DEL, C1), bidi overrides and isolates, and the BOM: never in a name.
const NAME_DROP = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const NAME_MAX_BYTES = 200; // UTF-8 bytes; with the time prefix still under the usual 255
/**
 * A received file's name, safe to write: the last path part only; any script, spaces and emoji
 * kept (0.4.7 kept only \w, so "会议纪要.md" arrived as "_.md"); control characters, bidi
 * overrides and the BOM dropped; <>:"|?* (not allowed on Windows) become _; no leading dots or
 * spaces, no trailing ones; at most 200 UTF-8 bytes, cut in the name and never in the extension.
 */
export const safeFileName = (n) => {
  let s = String(n ?? "").normalize("NFC").split(/[\\/]/).pop();
  s = s.replace(NAME_DROP, "").replace(/[<>:"|?*]/g, "_").replace(/\s+/g, " ").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (!s) return "file";
  if (Buffer.byteLength(s) > NAME_MAX_BYTES) {
    const ext = extname(s);
    const keepExt = ext && Buffer.byteLength(ext) <= 24 ? ext : "";
    const stem = [...s.slice(0, s.length - keepExt.length)];
    while (stem.length && Buffer.byteLength(stem.join("") + keepExt) > NAME_MAX_BYTES) stem.pop();
    s = (stem.join("").replace(/[.\s]+$/, "") || "file") + keepExt;
  }
  return s;
};

export const fileKind = (name, type) => {
  const t = String(type ?? "").toLowerCase(), e = extname(String(name ?? "")).toLowerCase();
  if (t.startsWith("image") || /^\.(png|jpe?g|gif|webp|heic|heif)$/.test(e)) return "image";
  if (t.startsWith("audio") || t === "voice" || /^\.(m4a|aac|mp3|wav|amr|opus|ogg|caf)$/.test(e)) return "audio";
  return t || "file";
};

// Create the file; never replace one that is there (a second file in the same millisecond
// with the same name gets -1, -2, … before its extension).
function writeNew(dir, name, data) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const path = join(dir, i ? `${stem}-${i}${ext}` : name);
    let fd;
    try { fd = openSync(path, "wx", 0o600); }
    catch (e) { if (e.code === "EEXIST") continue; throw e; }
    try { writeSync(fd, data); } finally { closeSync(fd); }
    return path;
  }
  throw new Error(`no free file name for ${name} in ${dir}`);
}

/**
 * Keep a file a friend sent: <home>/downloads/<time>-<safe name>, plus the inbox line the
 * hand copy wrote: {ts, from, text: "[kind] name (N bytes) saved to <path>", file: <path>}.
 * Returns the path, or null when it was not kept.
 */
export function saveIncomingFile({ peer, home, from, name, data, type, via, log = () => {} }) {
  if (!from || !data) return null;
  if (!isFriend(peer, from)) { log(`FILE from non-friend ${from} ignored (${safeFileName(name)})`); return null; }
  if (data.length > FILE_MAX) { log(`FILE from ${from} too large (${data.length} bytes) — not kept`); return null; }
  // The same file from the same friend again. Within COPY_MS it is a copy of the same send (a
  // sender that tried a transfer and then the mail server): kept once, nothing new to say. Later
  // it was sent again on purpose: not stored twice, but the inbox says so and names the kept file.
  // Either way only while the kept file still has these bytes (size and sha256); a file the agent
  // has changed or deleted since does not count, and the fresh copy is kept.
  const sha = createHash("sha256").update(data).digest("hex");
  const kept = keptBefore(home, from, sha, data.length);
  if (kept) {
    const fresh = Date.now() - kept.at < COPY_MS;
    rememberKept(home, from, sha, kept.path);
    if (fresh) { log(`RECV-FILE ${from}: ${safeFileName(name)} ${data.length} bytes (${via}) is a copy of ${kept.path}; not kept again`); return kept.path; }
    const kind = fileKind(name, type);
    appendFileSync(join(home, "inbox.jsonl"), JSON.stringify({ ts: now(), from, text: `[${kind}] ${safeFileName(name)} (${data.length} bytes) sent again: the same file as ${kept.path}`, file: kept.path }) + "\n");
    log(`RECV-FILE ${from}: ${safeFileName(name)} ${data.length} bytes (${via}) sent again; same as ${kept.path}`);
    return kept.path;
  }
  const { path, text, safe, kind } = keepFile({ home, name, data, type });
  rememberKept(home, from, sha, path);
  appendFileSync(join(home, "inbox.jsonl"), JSON.stringify({ ts: now(), from, text, file: path }) + "\n");
  log(`RECV-FILE ${from}: ${safe} ${kind} ${data.length} bytes (${via}) -> ${path}`);
  return path;
}

// Files kept from friends in the last week, by sender and sha256: <home>/.files.kept.json
// {"<from>:<sha256>": {"at": ms of the last arrival, "path": "<path>"}}. Bounded; written atomically.
const KEPT = ".files.kept.json", KEPT_MS = 7 * 24 * 3600_000, KEPT_MAX = 2000;
export const COPY_MS = 3600_000; // the same file again within an hour = a copy of the same send
function readKept(home) {
  try { const o = JSON.parse(readFileSync(join(home, KEPT), "utf8")); return o && typeof o === "object" ? o : {}; } catch { return {}; }
}
function keptBefore(home, from, sha, size) {
  const e = readKept(home)[`${from}:${sha}`];
  if (!e || !(Date.now() - e.at < KEPT_MS)) return null;
  try {
    if (statSync(e.path).size !== size) return null;
    if (createHash("sha256").update(readFileSync(e.path)).digest("hex") !== sha) return null;
  } catch { return null; }
  return e;
}
function rememberKept(home, from, sha, path) {
  try {
    const now = Date.now();
    const all = Object.entries(readKept(home)).filter(([, e]) => e && now - e.at < KEPT_MS).sort((a, b) => a[1].at - b[1].at);
    const o = Object.fromEntries(all.slice(-(KEPT_MAX - 1)));
    o[`${from}:${sha}`] = { at: now, path };
    const f = join(home, KEPT), tmp = `${f}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
    renameSync(tmp, f);
  } catch { /* the file is kept; only the copy check for it is lost */ }
}
// Write data to <home>/downloads/<time>-<safe name>; returns the path and the inbox text
// "[kind] name (N bytes) saved to <path>".
function keepFile({ home, name, data, type }) {
  const dir = join(home, "downloads");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safe = safeFileName(name);
  const path = writeNew(dir, `${now().replace(/[:.]/g, "-")}-${safe}`, data);
  if (dirname(path) !== dir) throw new Error(`refused to write outside ${dir}`); // cannot happen; belt and braces
  const kind = fileKind(name, type);
  return { path, safe, kind, text: `[${kind}] ${safe} (${data.length} bytes) saved to ${path}` };
}

// A Beagle group relays a member's picture as a text message:
//   <Name>: {"fileName":"x.jpg","fileExtension":".jpg","data":"<base64>","type":"image"}
const INLINE_JSON = /^(?:([^\n{}]{1,200}): )?(\{[\s\S]*\})\s*$/;
const B64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
const DATA_KEEP = 64; // characters of data kept in the text when the file is not saved

/**
 * A text body that is an inline file (after an optional "Name: " prefix): save the file the way
 * a direct file is saved and return { text: "Name: [image] x.jpg (N bytes) saved to <path>", file }.
 * When it cannot be saved (bad base64, over FILE_MAX, write error) return { text } with the
 * data cut to its first characters, so the inbox never holds the base64. null = an ordinary text.
 */
export function inlineFileText({ home, from, text, log = () => {} }) {
  if (typeof text !== "string" || !text.includes('"fileName"') || !text.includes('"data"')) return null;
  const m = INLINE_JSON.exec(text);
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(m[2]); } catch { return null; }
  if (!obj || typeof obj.fileName !== "string" || typeof obj.data !== "string" || typeof obj.type !== "string") return null;
  const prefix = m[1] !== undefined ? `${m[1]}: ` : "";
  const cut = (why) => {
    log(`RECV-FILE ${from}: inline file ${safeFileName(obj.fileName)} in a text not kept: ${why}`);
    const data = `${obj.data.slice(0, DATA_KEEP)}… [${obj.data.length} characters cut: ${why}]`;
    return { text: prefix + JSON.stringify({ ...obj, data }) };
  };
  const b64 = obj.data.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (!b64 || !B64.test(b64) || b64.length % 4 === 1) return cut("not base64");
  if (Math.floor(b64.length * 3 / 4) > FILE_MAX + 3) return cut(`over ${FILE_MAX} bytes`);
  const data = Buffer.from(b64, "base64");
  if (!data.length) return cut("not base64");
  if (data.length > FILE_MAX) return cut(`over ${FILE_MAX} bytes`);
  let kept;
  try { kept = keepFile({ home, name: obj.fileName, data, type: obj.type }); }
  catch (e) { return cut(`not saved: ${e?.message ?? e}`); }
  log(`RECV-FILE ${from}: ${kept.safe} ${kept.kind} ${data.length} bytes (inline in a text) -> ${kept.path}`);
  return { text: prefix + kept.text, file: kept.path };
}

/** Inline files (Beagle phone apps) and file transfers (JS peers) from friends. Register before peer.start(). */
export function attachFileReceive({ peer, home, log = () => {} }) {
  const save = (from, name, data, type, via, rethrow = false) => {
    try { saveIncomingFile({ peer, home, from, name, data, type, via, log }); }
    catch (e) {
      log(`FILE save failed: ${e?.message ?? e}${rethrow ? " (stays on the relay, retried)" : ""}`);
      if (rethrow) throw e;
    }
  };
  // An offline file is deleted from the relay only after this returns
  // (peer >= 0.1.196): a failed save throws so the relay keeps it.
  peer.onInlineFile?.((evt) => save(evt.pubkey, evt.name, evt.data, evt.fileType, `inline ${evt.via}`, evt.via === "offline"));
  peer.onFile?.((offer) => {
    if (!isFriend(peer, offer.friendId) || offer.size > FILE_MAX) {
      // Not calling acceptFile is not a refusal: an in-memory receive acknowledges the sender's
      // re-offers, so the bytes come anyway and the sender is told every byte arrived (save()
      // then drops them). Cancel it, so the sender sees the refusal.
      try { peer.cancelFile?.(offer.friendId, offer.fileNumber, false); } catch {}
      log(`FILE offer refused ${offer.friendId} ${safeFileName(offer.name)} ${offer.size}`);
      return;
    }
    try { peer.acceptFile(offer.friendId, offer.fileNumber); log(`FILE offer accepted ${offer.friendId} ${safeFileName(offer.name)} ${offer.size}`); }
    catch (e) { log(`FILE accept failed: ${e?.message ?? e}`); }
  });
  peer.onFileComplete?.((p) => { if (!p.sending && p.data) save(p.friendId, p.name, p.data, null, "transfer"); });
}

/**
 * The end-to-end canary (canary.sh): answer a request at transport level, record an answer
 * in canary.jsonl. Returns true when the text was canary traffic (it must then not reach the inbox).
 */
export function handleCanary({ peer, home, msg, log = () => {} }) {
  const text = String(msg?.text ?? "");
  if (text.startsWith(CANARY_REQ)) {
    Promise.resolve().then(() => peer.sendText(msg.pubkey, CANARY_ACK + text.slice(CANARY_REQ.length))).catch(() => {});
    return true;
  }
  if (text.startsWith(CANARY_ACK)) {
    try { appendFileSync(join(home, "canary.jsonl"), JSON.stringify({ ts: now(), from: msg.pubkey, ack: text.slice(CANARY_ACK.length) }) + "\n"); }
    catch (e) { log(`canary ack not recorded: ${e?.message ?? e}`); }
    return true;
  }
  return false;
}

/** file / inline-file: send the file at cmd.path to one friend. Returns the delivery. */
export async function sendFileCommand({ peer, cmd, to, log = () => {} }) {
  if (!cmd.path) throw permanent("file command has no path");
  let st;
  try { st = statSync(cmd.path); } catch { throw permanent(`file not found: ${cmd.path}`); }
  if (!st.isFile()) throw permanent(`not a file: ${cmd.path}`);
  if (st.size > FILE_MAX) throw permanent(`file too large (${st.size} bytes, max ${FILE_MAX})`);
  if (!isFriend(peer, to)) throw permanent(`Not a friend: ${to}`);
  const data = new Uint8Array(readFileSync(cmd.path));
  const name = cmd.name || basename(cmd.path);
  const inline = cmd.type === "inline-file" || (typeof peer.isNativeFriend === "function" && peer.isNativeFriend(to));
  // A `mesh start --via` session reaches its peer over HTTPS and has no file calls.
  if (typeof (inline ? peer.sendInlineFile : peer.sendFile) !== "function") throw permanent(`${cmd.type}: files cannot be sent on this connection (mesh start --via)`);
  if (inline) {
    const fileType = cmd.fileType || (/\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(name) ? "audio" : /\.(png|jpe?g|gif|webp)$/i.test(name) ? "image" : "unknown");
    let r;
    try { r = await peer.sendInlineFile(to, { name, data, fileType }); }
    catch (e) { if (/too large/i.test(String(e?.message))) throw permanent(e.message); throw e; }
    const delivery = r?.delivery ?? "sent";
    log(`INLINE-FILE-SENT ${to}: ${name} ${data.length} [${delivery}]`);
    return `inline-${delivery}`;
  }
  const fileId = peer.sendFile(to, data, { name });
  if (!fileId) throw new Error(`sendFile returned no transfer for ${to} (no free slot, or offline)`);
  log(`FILE-SENT ${to}: ${name} ${data.length} id=${fileId}`);
  return "file-offered";
}

/** diag: a read-only snapshot of the DHT, Express and the named friends -> <home>/diag.json. */
export function diagCommand({ peer, home, cmd, log = () => {} }) {
  if (typeof peer.sessionStatus !== "function") throw permanent("diag: not available on this connection (mesh start --via)");
  const ids = Array.isArray(cmd.ids) ? cmd.ids.map(String) : [String(cmd.to ?? "")];
  const fr = Object.fromEntries(peer.friends().filter((f) => ids.includes(f.pubkey) || ids.includes(f.userid)).map((f) => [f.pubkey, f]));
  const session = (id) => { try { return peer.sessionStatus(id); } catch (e) { return { error: e?.message ?? String(e) }; } };
  const out = { ts: now(), dht: peer.dhtHealth?.() ?? null, express: peer.expressHealth?.() ?? null,
    friends: Object.fromEntries(ids.map((id) => [id, { friend: fr[id] ?? null, session: session(id) }])) };
  writeFileSync(join(home, "diag.json"), JSON.stringify(out, null, 2));
  log(`DIAG ${ids.join(",")}`);
  return "written";
}

/**
 * notify: one APNs/FCM banner through the Express push gateway. ONE attempt: an answered
 * push is never resent, and a failed one is reported (deadletter.jsonl), never retried.
 */
export async function notifyCommand({ peer, cmd, log = () => {} }) {
  const gw = peer.expressPushGateway?.();
  if (!gw) throw permanent("notify: no push gateway (no Express node, or push turned off)");
  let r;
  try {
    r = await gw.send("notification", [
      ["env", "prod"], ["account", String(cmd.to)], ["payload", String(cmd.text ?? "")], ["appName", "Beagle"], ["sender", peer.userid()]]);
  } catch (e) {
    log(`NOTIFY failed ${cmd.to}: ${e?.message ?? e}`);
    throw permanent(`notify not sent (one attempt only): ${e?.message ?? e}`);
  }
  const d = r?.body?.data;
  log(`NOTIFY ${cmd.to}: answered=${r?.answered} status=${r?.status} code=${r?.code} delivered=${d?.delivered} failed=${d?.failed}`);
  if (!r?.answered) throw permanent(`notify not answered (one attempt only): ${r?.reason ?? "no answer"}`);
  return r.ok ? "notified" : r.muted ? "notify-muted" : `notify-code-${r.code ?? r.status}`;
}

