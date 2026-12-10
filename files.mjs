// files.mjs — receive and send files over the Decent peer mesh.
//
// Receive (peerd.mjs):
//   - Inline files from iOS/Android Beagle apps (peer.onInlineFile)
//   - Large file transfers from JS peers (peer.onFile -> acceptFile -> peer.onFileComplete)
//   Both are friends-only, sanitized, size-capped, saved under <home>/downloads/,
//   and announced in inbox.jsonl with { ts, from, text, file, via }.
//
// Send (outbox.mjs via `mesh send-file <userid> <path> [--name <name>]`):
//   - Native Beagle clients (peer.isNativeFriend): sendInlineFile (cap 3.5 MB).
//   - JS peers (agent-to-agent): peer.sendFile + wait for onFileComplete (cap 100 MB).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

export const FILE_MAX_BYTES = 100 * 1024 * 1024;       // 100 MB for JS-to-JS file transfer
export const INLINE_MAX_BYTES = 3.5 * 1024 * 1024;     // 3.5 MB safe cap for Carrier inline base64 envelope
export const TRANSFER_TIMEOUT_MS = 10 * 60 * 1000;     // 10 min max wait for a large file transfer

const permanent = (message) => Object.assign(new Error(message), { permanent: true });

export const safeName = (n) =>
  (String(n ?? "").split(/[\\/]/).pop().replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "") || "file").slice(-80);

export const kindOf = (name, type) => {
  const t = String(type ?? "").toLowerCase();
  const e = extname(String(name ?? "")).toLowerCase();
  if (t.startsWith("image") || /^\.(png|jpe?g|gif|webp|heic|heif)$/.test(e)) return "image";
  if (t.startsWith("audio") || t === "voice" || /^\.(m4a|aac|mp3|wav|amr|opus|ogg|caf)$/.test(e)) return "audio";
  if (t.startsWith("video") || /^\.(mp4|mov|webm|mkv|m4v)$/.test(e)) return "video";
  return t || "file";
};

const inlineFileType = (name) => {
  const k = kindOf(name);
  if (k === "image" || k === "audio") return k;
  if (/^\.(txt|md|json|csv|log|yml|yaml)$/.test(extname(String(name ?? "")).toLowerCase())) return "text";
  return "unknown";
};

const isFriend = (peer, id) =>
  peer.friends().some((f) => (f.pubkey === id || f.userid === id) && f.status !== "requested");

/**
 * Attach incoming file handlers to a Peer BEFORE peer.start().
 * Saves accepted files into <home>/downloads/ and appends an inbox.jsonl record.
 */
export function attachFileReceiver({ home, peer, log = () => {}, maxBytes = FILE_MAX_BYTES, now = () => new Date().toISOString() }) {
  const P = (f) => join(home, f);

  function saveFile(from, name, data, type, via) {
    if (!from || !data) return null;
    if (!isFriend(peer, from)) {
      log(`FILE from non-friend ${from} ignored (${name})`);
      return null;
    }
    const buf = data instanceof Uint8Array ? data : Buffer.from(data);
    if (buf.length > maxBytes) {
      log(`FILE from ${from} too large (${buf.length} bytes > ${maxBytes}) — not kept`);
      return null;
    }
    const clean = safeName(name);
    mkdirSync(P("downloads"), { recursive: true });
    const ts = now();
    let dest = P(join("downloads", `${ts.replace(/[:.]/g, "-")}-${clean}`));
    if (existsSync(dest)) dest = P(join("downloads", `${ts.replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}-${clean}`));
    writeFileSync(dest, buf);
    const kind = kindOf(clean, type);
    appendFileSync(
      P("inbox.jsonl"),
      JSON.stringify({ ts, from, text: `[${kind}] ${clean} (${buf.length} bytes) saved to ${dest}`, file: dest, via }) + "\n",
    );
    log(`RECV-FILE ${from}: ${clean} ${kind} ${buf.length} bytes (${via}) -> ${dest}`);
    return dest;
  }

  if (typeof peer.onInlineFile === "function") {
    peer.onInlineFile((evt) => {
      try { saveFile(evt.pubkey, evt.name, evt.data, evt.fileType, `inline ${evt.via ?? "online"}`); }
      catch (e) { log(`FILE save failed: ${e.message}`); }
    });
  }

  if (typeof peer.onFile === "function") {
    peer.onFile((offer) => {
      const from = offer.friendId ?? offer.pubkey;
      const size = Number(offer.size ?? 0);
      if (!isFriend(peer, from) || size > maxBytes) {
        log(`FILE offer refused ${from} ${offer.name} ${size}`);
        try { peer.cancelFile?.(from, offer.fileNumber, false); } catch {}
        return;
      }
      try {
        peer.acceptFile(from, offer.fileNumber);
        log(`FILE offer accepted ${from} ${offer.name} ${size}`);
      } catch (e) {
        log(`FILE accept failed: ${e.message}`);
      }
    });
  }

  if (typeof peer.onFileComplete === "function") {
    peer.onFileComplete((p) => {
      if (!p.sending && p.data) {
        try { saveFile(p.friendId ?? p.pubkey, p.name, p.data, null, "transfer"); }
        catch (e) { log(`FILE save failed: ${e.message}`); }
      }
    });
  }

  return { saveFile };
}

/**
 * Creates a file sender bound to a Peer (attaches one shared onFileComplete / onFileCancel
 * listener so concurrent sends never leak listeners).
 */
export function createFileSender({
  peer,
  log = () => {},
  maxBytes = FILE_MAX_BYTES,
  inlineMaxBytes = INLINE_MAX_BYTES,
  transferTimeoutMs = TRANSFER_TIMEOUT_MS,
}) {
  const inflight = new Map(); // fileId -> { resolve, reject, timer }

  if (typeof peer.onFileComplete === "function") {
    peer.onFileComplete((p) => {
      if (!p.sending) return;
      const entry = inflight.get(p.fileId);
      if (!entry) return;
      clearTimeout(entry.timer);
      inflight.delete(p.fileId);
      entry.resolve("transferred");
    });
  }

  if (typeof peer.onFileCancel === "function") {
    peer.onFileCancel((p) => {
      const entry = inflight.get(p.fileId);
      if (!entry) return;
      clearTimeout(entry.timer);
      inflight.delete(p.fileId);
      entry.reject(new Error(`file transfer cancelled (${p.reason ?? "cancelled"})`));
    });
  }

  return async function sendFile(to, filePath, customName) {
    if (!filePath || typeof filePath !== "string") throw permanent("missing file path");
    let st;
    try { st = statSync(filePath); }
    catch { throw permanent(`file not found: ${filePath}`); }
    if (!st.isFile()) throw permanent(`not a regular file: ${filePath}`);
    if (st.size === 0) throw permanent(`empty file: ${filePath}`);
    if (st.size > maxBytes) throw permanent(`file too large (${st.size} bytes > ${maxBytes})`);

    const f = peer.friends().find((x) => x.pubkey === to || x.userid === to);
    if (!f) throw permanent(`Not a friend: ${to}`);
    if (f.status === "requested") throw new Error("waiting for the friend to accept the request");
    if (f.status !== "online") throw new Error("friend is offline — file transfer requires a live session");

    const id = f.pubkey;
    const name = safeName(customName || basename(filePath));
    const data = readFileSync(filePath);
    const isNative = typeof peer.isNativeFriend === "function" ? peer.isNativeFriend(id) : (f.protoVersion ?? 0) < 2;

    if (isNative) {
      if (data.length > inlineMaxBytes) {
        throw permanent(`file too large for native inline transfer (${data.length} bytes > ${inlineMaxBytes})`);
      }
      if (typeof peer.sendInlineFile !== "function") throw permanent("peer does not support sendInlineFile");
      await peer.sendInlineFile(id, { name, data, fileType: inlineFileType(name) });
      return "inline";
    }

    if (typeof peer.sendFile !== "function") throw permanent("peer does not support sendFile");
    const fileId = peer.sendFile(id, data, { name });
    if (!fileId) throw new Error("no free file-transfer slot");
    log(`SEND-FILE offer ${id}: ${name} (${data.length} bytes, fileId=${fileId})`);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        inflight.delete(fileId);
        try { peer.cancelFileById?.(id, fileId, true); } catch {}
        reject(new Error(`file transfer timed out after ${Math.round(transferTimeoutMs / 1000)}s`));
      }, transferTimeoutMs);
      inflight.set(fileId, { resolve, reject, timer });
    });
  };
}
