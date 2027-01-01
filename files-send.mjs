// files-send.mjs — `mesh send-file`: one file to one friend, whatever state the friend is in.
//
//   outbox command  {"type":"send-file","to":"<userid>","path":"/abs/file","name":"optional","ref":"optional"}
//                   (the same line the unmerged agent-mesh-files branch wrote; it now does something)
//
// The way is chosen here, not by the agent:
//   1. friend online, a JS peer  -> direct transfer (the toxcore file channel). Done = the SDK's
//      file-complete for our send, i.e. the friend acknowledged every byte.
//   2. friend offline, or the transfer ended without completing -> the inline file envelope
//      ({data, fileExtension, fileName, type}, byte for byte what peer.sendInlineFile sends) as a
//      text with a delivery id that is fixed for this job. Online it goes live; offline it is
//      stored on the mail server (Express), and the friend's doorbell tells it at once. A receipt
//      (the friend's text ACK) within inlineAckMs = received; otherwise it is on the mail server.
//   3. A file that does not fit a message waits for an online friend and uses a transfer.
//   The peer library learns whether a phone speaks DNFT1 from its answer to the offer.
//   When a "live" try finds no live session, the SDK posts to the mail server instead; if that is
//   refused (413) the job waits until the friend has been offline and is back (job.waitNextOnline),
//   so the same megabytes are not uploaded again and again while the friend stays "online".
//
// One file, not two: every inline attempt of a job carries the same delivery id, so a receiving
// SDK shows it once however often it went out (live and mail server). A transfer followed by an
// inline copy is dropped by the receiver as a copy of a file it already kept (sha256 per sender,
// commands.mjs, agent-mesh 0.4.8+).
//
// Uses @decentnetwork/peer calls that exist already: no new packet, no wire change, no
// friend-rule change.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { contentTypeForFileName } from "@decentnetwork/peer";
import { FILE_MAX, isFriend } from "./commands.mjs";
import { forgetGroup, groupTooLarge, isGuessedGroup, isKnownGroup, rememberGroup } from "./groups.mjs";

export const SEND_FILE_DEFAULTS = {
  transferMaxMs: 30 * 60_000, // safety cap only: the SDK ends a stalled transfer itself after 60 s
  inlineAckMs: 15_000,        // after the inline file went out (live or mail server), wait this long for the receipt
  waitingMaxBytes: 512 * 1024 * 1024, // copies of files still waiting to be sent, in all (files-waiting/)
};
// The mail server never takes a message over 16 MiB - 4 KiB of plaintext (express offline_limits
// HARD_PLUS_MAX); free senders get 5 MiB. Past the hard cap nothing is posted at all.
export const MAIL_HARD_MAX = 16 * 1024 * 1024 - 4 * 1024;
// A conservative raw-file estimate for one envelope, retained for callers displaying limits.
export const PHONE_FILE_MAX = Math.floor((MAIL_HARD_MAX - 512) * 3 / 4);
// What a phone app has been seen to take live (closed lab, 2026-12-27: peer 0.1.199 to the
// native core, two runs each, direct and relay, no loss and 1 % loss): 4 MB arrived every time,
// 5.5 MB 7 times in 8, 7 MB and more mostly not (the core lost the friend after about 30 s and the
// sender was left with "accepted"). A larger file is still sent; the sender is told so plainly.
export const PHONE_LIVE_PROVEN = 4_000_000;
export const phoneSizeNote = (bytes) => `${mb(bytes)} is more than the 4 MB a phone app has been seen to take live; a larger file often does not arrive. If they do not confirm it, tell them, and send a smaller version (compressed)`;

const permanent = (message) => Object.assign(new Error(message), { permanent: true });
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const tooLarge = (e) => /status=413|too large/i.test(String(e?.message ?? e));

// The mail server cannot be asked for its limit (Express has no such route), and it answers 413
// only after the whole body was sent: 8.7 MB took 107 s on 2026-12-26 before lens refused it.
// So the first refusal is remembered in <home>/mail-limit.json: a later file whose encoded form is
// at least that large is not uploaded again, it waits for a direct transfer. The memory lasts 24 h
// (the server or the sender's plan may change), and a larger post the server takes clears it.
export const MAIL_LIMIT_TTL_MS = 24 * 3600_000;
const limitInMemory = new Map(); // without a home (tests, embedding)
const limitFile = (home) => join(home, "mail-limit.json");
function readMailLimit(home) {
  if (!home) return limitInMemory.get("") ?? null;
  try {
    const r = JSON.parse(readFileSync(limitFile(home), "utf-8"));
    return Number.isFinite(r?.refusedBytes) && Number.isFinite(r?.at) ? r : null;
  } catch { return null; }
}
function writeMailLimit(home, r) {
  if (!home) { if (r) limitInMemory.set("", r); else limitInMemory.delete(""); return; }
  try {
    if (r) writeFileSync(limitFile(home), JSON.stringify(r) + "\n", { mode: 0o600 });
    else unlinkSync(limitFile(home));
  } catch { /* memory only matters for speed; never fail a send over it */ }
}
/** The smallest encoded size the mail server refused within the last 24 h, or null. */
export function mailLimitKnown(home, now = Date.now()) {
  const r = readMailLimit(home);
  return r && now - r.at < MAIL_LIMIT_TTL_MS ? r.refusedBytes : null;
}
function noteMailRefused(home, bytes, now = Date.now()) {
  const known = mailLimitKnown(home, now);
  if (known === null || bytes < known) writeMailLimit(home, { refusedBytes: bytes, at: now });
}
function noteMailTook(home, bytes, now = Date.now()) {
  const r = readMailLimit(home);
  // The server took this size: a refusal at or below it no longer holds, nor does an expired one.
  if (r && (bytes >= r.refusedBytes || now - r.at >= MAIL_LIMIT_TTL_MS)) writeMailLimit(home, null);
}

/** The type the inline envelope carries, as peer's inlineFileTypeFor(name). */
export function inlineFileType(name) {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".heif", ".bmp"].includes(ext)) return "image";
  if ([".m4a", ".mp3", ".aac", ".wav", ".ogg"].includes(ext)) return "audio";
  if ([".txt", ".md", ".log"].includes(ext)) return "text";
  return "unknown";
}

/** The inline file envelope exactly as peer.sendInlineFile builds it (keys in this order). */
export function inlineEnvelope(name, data, type = inlineFileType(name)) {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
  const base = dot > 0 ? name.slice(0, dot) : name;
  return JSON.stringify({ data: Buffer.from(data).toString("base64"), fileExtension: ext, fileName: base, type });
}

// sendTextUntilAck wraps the JSON in another JSON object and base64url encodes it.
// Native inline sends can use that path too (protoVersion >= 2 or a peer option),
// with an SDK-generated ID. Reserve 32 ASCII bytes for that ID.
export function wrappedInlineBytes(envelope, id) {
  const body = JSON.stringify({ t: "msg", id, text: envelope });
  return Buffer.byteLength("\x1eDNPACK1:") + Math.ceil(Buffer.byteLength(body) * 4 / 3);
}

// One listener set per peer: our sends' file-complete / file-cancel, by friend and fileId.
const watchers = new WeakMap();
function transfers(peer) {
  let w = watchers.get(peer);
  if (w) return w;
  const waiting = new Map();
  const k = (friend, id) => `${friend}:${id}`;
  peer.onFileProgress?.((p) => { if (p?.sending) { const x = waiting.get(k(p.friendId, p.fileId)); if (x) x.acked = p.received; } });
  peer.onFileComplete?.((p) => { if (p?.sending) waiting.get(k(p.friendId, p.fileId))?.done({ ok: true }); });
  peer.onFileCancel?.((p) => {
    // No reason = the friend's side sent FILECONTROL KILL: its program refused (or stopped) it.
    if (p?.sending) waiting.get(k(p.friendId, p.fileId))?.done({ ok: false, reason: p.reason ?? "the friend cancelled it", refused: !p.reason, error: p.error });
  });
  w = {
    wait(friend, fileId, ms) {
      return new Promise((resolve) => {
        const key = k(friend, fileId);
        const entry = { acked: 0 };
        const timer = setTimeout(() => entry.done({ ok: false, reason: `no end after ${Math.round(ms / 1000)} s` }), ms);
        timer.unref?.();
        entry.done = (r) => { clearTimeout(timer); waiting.delete(key); resolve({ ...r, acked: entry.acked }); };
        waiting.set(key, entry);
      });
    },
  };
  watchers.set(peer, w);
  return w;
}

/**
 * Run one send-file job. Returns {delivery, via, name, bytes, sha256, ...}:
 *   delivery "received"    kept "yes": a Beagle phone app (which always keeps a file) acknowledged
 *                          every byte (via "transfer") or sent its receipt for the inline file
 *                          (via "live"/"mail-server")
 *   delivery "delivered"   kept "unconfirmed": the same receipt from any other program (an agent:
 *                          agent-mesh, agentnet, beagle on a computer, …). Its SDK acknowledges a
 *                          file whether or not the program keeps it, and agent-mesh before 0.4.5
 *                          drops every file. Saved for certain only when that agent says so.
 *   delivery "mail-server" stored on the mail server, no receipt yet: delivered when the friend is back
 *   delivery "unconfirmed" a Beagle phone app took it live but its device did not acknowledge it
 * Throws to be retried (job.waitOnline set: retried as soon as the friend is online), or with
 * .permanent never.
 */
export async function sendFileAnyWay({ peer, cmd, job, to, hasExpress, home, cfg: over = {}, log = () => {}, progress = () => {} }) {
  const cfg = { ...SEND_FILE_DEFAULTS, ...over };
  const data = readSource(cmd, job);
  const sha = sha256(data);
  job.bytes = data.length; // for `mesh files`
  // What this job has tried so far; kept in the outbox state across retries and restarts.
  if (!job.file || job.file.sha256 !== sha) job.file = { sha256: sha, tried: [], ...(job.file?.waiting ? { waiting: job.file.waiting } : {}) };
  try {
    return await attempt({ peer, cmd, job, to, hasExpress, home, cfg, log, progress, data, sha });
  } catch (e) {
    // It stays queued: from now on it is sent from a copy in the mesh home, because the agent's
    // file (often a scratch file) may be gone by the next try.
    if (!e?.permanent && home) keepWaitingCopy({ home, job, data, cfg, log, why: e?.message ?? String(e) });
    // Whatever failed while the friend was offline, the friend coming online is the best next try.
    if (!e?.permanent && job.friendWasOnline === false) job.waitOnline = true;
    throw e;
  } finally {
    if (job.file) delete job.file.now;
  }
}

/** The bytes to send: the job's own waiting copy if it has one (and it is intact), else cmd.path. */
function readSource(cmd, job) {
  const w = job.file?.waiting;
  if (w) {
    try { const d = new Uint8Array(readFileSync(w)); if (sha256(d) === job.file.sha256) return d; } catch {}
  }
  if (!cmd.path) throw permanent("send-file has no path");
  let st;
  try { st = statSync(cmd.path); } catch { throw permanent(`file not found: ${cmd.path}`); }
  if (!st.isFile()) throw permanent(`not a file: ${cmd.path}`);
  if (st.size === 0) throw permanent(`file is empty: ${cmd.path}`);
  if (st.size > FILE_MAX) throw permanent(`file too large (${st.size} bytes, max ${FILE_MAX})`);
  return new Uint8Array(readFileSync(cmd.path));
}

/** Copy a file that stays queued into <home>/files-waiting/ (0600), at most cfg.waitingMaxBytes in
 *  all. Full: the job is given up now (dead letter), not hours later with "file not found". */
function keepWaitingCopy({ home, job, data, cfg, log, why }) {
  if (job.file?.waiting) { try { statSync(job.file.waiting); return; } catch {} }
  const dir = join(home, "files-waiting");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let used = 0;
  for (const n of readdirSync(dir)) { try { used += statSync(join(dir, n)).size; } catch {} }
  if (used + data.length > cfg.waitingMaxBytes) {
    throw permanent(`${why}; and it cannot wait: the files already waiting take ${mb(used)} of ${mb(cfg.waitingMaxBytes)} (files-waiting/)`);
  }
  const path = join(dir, `${job.line}-${job.file.sha256.slice(0, 16)}`);
  writeFileSync(path, data, { mode: 0o600 });
  job.file.waiting = path;
  log(`SEND-FILE waiting copy ${path} (${data.length} bytes)`);
}
/** Delete a finished job's waiting copy. */
export function dropWaitingCopy(job) {
  if (job?.file?.waiting) { try { unlinkSync(job.file.waiting); } catch {} delete job.file.waiting; }
}
/**
 * Delete the waiting copy of a withdrawn job. Only a file the daemon itself made in
 * <home>/files-waiting/ is deleted: never the user's own file, never a copy another job uses.
 */
export function dropWithdrawnCopy(home, copy, { original, inUse = [] } = {}) {
  if (!copy) return;
  const dir = join(home, "files-waiting"), name = basename(String(copy));
  if (basename(dirname(String(copy))) !== "files-waiting" || !/^\d+-[0-9a-f]{16}$/.test(name)) return;
  const path = join(dir, name);
  const real = (p) => { try { return realpathSync(String(p)); } catch { return resolve(String(p)); } };
  if (original && real(original) === real(path)) return;
  if (inUse.some((p) => p && real(p) === real(path))) return;
  try { if (lstatSync(dir).isDirectory() && lstatSync(path).isFile()) unlinkSync(path); } catch {}
}

// Whether an earlier try may have reached the friend or the mailbox (kept on the job, outside
// job.file, which starts over when the content changes). `mesh withdraw` says so.
const mayLeave = (job) => { const before = job.mayHaveLeft === true; job.mayHaveLeft = true; return () => { if (!before) delete job.mayHaveLeft; }; };
/** For a job an older daemon left: the same guess from what it recorded. */
export function mayHaveLeft(job) {
  if (job.mayHaveLeft !== undefined) return job.mayHaveLeft === true;
  const t = job.file?.transfer;
  return t?.acked > 0 || /^no end after/.test(String(t?.reason ?? "")) || !!job.file?.now
    || /^(the live send did not go through|the mail server did not take it)/.test(String(job.lastError ?? ""));
}
const mb = (n) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;

// Which receipts prove the file was kept. The receiving SDK (peer 0.1.197 and earlier) takes a
// small transfer into memory and acknowledges every byte, and confirms an inline file, whether or
// not the program has a file handler: agent-mesh before 0.4.5 has none and drops the file (live
// test 12-25, row 9). Nothing a sender sees today tells such an agent from one that keeps files
// (agentnet, beagle and agent-mesh all advertise "peer-<version>"). Only the Beagle phone apps
// are known to keep every file, so only their receipt is "received"; every other receipt is
// "delivered" with kept "unconfirmed". No wire change: the friend record's platform is all we use.
export function keepsFiles(friend) {
  const p = String(friend?.platform ?? "").toLowerCase();
  return p === "ios" || p === "android";
}
// From 0.4.11 agent-mesh names itself in appVersion ("agent-mesh-0.4.11"). Every agent-mesh from
// 0.4.5 on saves the files it receives, so such a friend is "a program that saves files". That is
// not the word "kept": its receipt is still the SDK's, so kept stays "unconfirmed" until the agent
// itself confirms. Other agents (agentnet, beagle, older agent-mesh) send "peer-<version>": unknown.
export function savesFiles(friend) {
  const m = /^agent-mesh-(\d+)\.(\d+)\.(\d+)/.exec(String(friend?.appVersion ?? ""));
  if (!m) return null;
  const [a, b, c] = m.slice(1).map(Number);
  return a > 0 || b > 4 || (b === 4 && c >= 5) ? String(friend.appVersion) : null;
}
function outcome(f, via, base, extra = {}) {
  if (keepsFiles(f)) return { delivery: "received", kept: "yes", via, ...base, ...extra };
  const program = savesFiles(f);
  return { delivery: "delivered", kept: "unconfirmed", saves: program ? "yes" : "unknown", ...(program ? { program } : {}), via, ...base, ...extra };
}

/** A file to a group: one post of the offline file message to the mail server, which the group
 *  pulls and relays to every member. "sent-to-group" = the mail server has it; no member has
 *  confirmed anything. Never a direct transfer or an inline message (a group relays that as text). */
async function sendToGroup({ peer, id, name, data, hasExpress, job, base, note, log, guessed, progress }) {
  const big = groupTooLarge(name, data.length, contentTypeForFileName(name), guessed);
  if (big) throw permanent(big);
  if (typeof peer.sendFileViaExpress !== "function") throw permanent("files cannot be sent to a group on this connection (mesh start --via)");
  if (!hasExpress) throw permanent("a group takes files through the mail server, and no mail server is configured");
  // Retried with the usual back-off whatever the group's status: the mail server is the way in.
  job.friendWasOnline = true;
  note("group");
  log(`SEND-FILE ${id}: ${name} ${data.length} bytes to a group, through the mail server`);
  mayLeave(job);
  try { progress(); } catch {}
  try {
    await peer.sendFileViaExpress(id, { name, data });
  } catch (e) {
    if (/too large|limit/i.test(String(e?.message ?? e))) throw permanent(`the mail server did not take it: ${e.message}`);
    throw new Error(`the mail server did not take it: ${e?.message ?? e}; trying again`);
  }
  return { delivery: "sent-to-group", via: "mail-server", group: true, ...base };
}

async function attempt({ peer, cmd, job, to, hasExpress, home, cfg, log, progress, data, sha }) {
  const f = peer.friends().find((x) => x.pubkey === to || x.userid === to);
  if (!f) throw permanent(`Not a friend: ${to}`);
  if (f.status === "requested" || !isFriend(peer, f.pubkey)) throw new Error("waiting for the friend to accept the request");
  const id = f.pubkey;
  const name = String(cmd.name || basename(String(cmd.path ?? ""))).split(/[\\/]/).pop() || "file";
  const state = job.file;
  const base = { name, bytes: data.length, sha256: sha };
  // The inline copies of this content share one id (a changed file gets a new one).
  const deliveryId = `${job.deliveryId ?? "f"}-${sha.slice(0, 12)}`;
  const note = (what) => { if (!state.tried.includes(what)) state.tried.push(what); };
  // What is going on right now, for mesh status while a long send runs (saved by the outbox).
  const step = (way, bytes) => { state.now = { way, bytes, since: Date.now() }; try { progress(); } catch {} };
  job.waitOnline = false;
  delete job.waitNextOnline;
  delete job.sawOffline;

  // A group: only the offline file message through the mail server (groups.mjs, feedback#325).
  // --no-group forgets it for good (also against later texts); --group remembers it.
  if (cmd.noGroup === true && forgetGroup(home, id, f.userid)) log(`GROUP ${id}: not a group (send-file --no-group)`);
  if (cmd.noGroup !== true && (cmd.group === true || isKnownGroup(home, id, f.userid))) {
    if (cmd.group === true && rememberGroup(home, f.userid ?? id, "--group")) log(`GROUP ${id}: remembered as a group (send-file --group)`);
    const guessed = cmd.group !== true && isGuessedGroup(home, id, f.userid);
    return sendToGroup({ peer, id, name, data, hasExpress, job, base, note, log, guessed, progress });
  }

  const native = typeof peer.isNativeFriend === "function" && peer.isNativeFriend(id);
  if (native) state.phone = true; else delete state.phone;
  const envelope = inlineEnvelope(name, data);
  const overHard = Buffer.byteLength(envelope) > MAIL_HARD_MAX ||
    wrappedInlineBytes(envelope, native ? "x".repeat(32) : deliveryId) > 16 * 1024 * 1024;
  const previousPhoneNote = state.phoneNote;
  delete state.phoneNote;
  const online = f.status === "online";
  // The outbox runs a waiting job at once only when the friend comes online after this attempt
  // found it offline; a friend that is online and still refuses is retried with the usual back-off.
  job.friendWasOnline = online;

  // Offer oversized files to phones too. The peer library alternates transports
  // until an answer pins the right one; an unanswered offer proves no capability.
  if ((!native || overHard || data.length > PHONE_LIVE_PROVEN) && online && typeof peer.sendFile === "function") {
    const guarded = native && !overHard && data.length > PHONE_LIVE_PROVEN;
    const previouslyTransferOnly = state.transferOnly === true;
    if (guarded) { state.transferOnly = true; progress(); }
    let fileId = null;
    delete state.transfer;
    try { fileId = peer.sendFile(id, data, { name, fileId: sha }); }
    catch (e) { state.transfer = { reason: e?.message ?? String(e) }; }
    if (fileId) {
      note("transfer");
      const unsent = mayLeave(job);
      step("transfer", data.length);
      const t0 = Date.now();
      log(`SEND-FILE ${id}: ${name} ${data.length} bytes, direct transfer ${fileId.slice(0, 12)}`);
      const r = await transfers(peer).wait(id, fileId, cfg.transferMaxMs);
      if (r.ok) { delete base.note; delete state.phoneNote; return outcome(f, "transfer", base, { ms: Date.now() - t0 }); }
      if (!r.acked && !/^no end after/.test(String(r.reason))) unsent();
      if (guarded && !previouslyTransferOnly && r.reason === "no-response" && !r.acked) { delete state.transferOnly; progress(); }
      state.transfer = { reason: r.reason, acked: r.acked, ...(r.refused ? { refused: true } : {}), ...(r.error ? { error: r.error } : {}) };
      log(`SEND-FILE ${id}: ${name} transfer ended at ${r.acked}/${data.length} bytes (${r.reason})`);
    } else {
      if (!state.transfer) state.transfer = { reason: "no transfer slot (or the friend went offline)" };
    }
  }

  // 2. Inline, live or on the mail server.
  // A transfer that just died means the friend is not really there, whatever its status still
  // says: then the mail server, not a live try.
  const gone = /timeout|peer-offline|no-response/.test(String(state.transfer?.reason ?? ""));
  const live = online && (!gone || (native && state.transfer?.reason === "no-response" && !state.transferOnly)) && !overHard;
  // The mail server's limit (this job's own 413, or one remembered within 24 h) holds only for the
  // mail server. A friend that is online gets the live message whatever the mail server refused
  // before (feedback#362: an 8 MB file to a phone that came online was never tried live).
  const refusedBefore = !live && !overHard ? mailLimitKnown(home) : null;
  if (refusedBefore !== null && envelope.length >= refusedBefore && !state.overLimit) {
    state.overLimit = true;
    log(`SEND-FILE ${id}: ${name} ${data.length} bytes (${envelope.length} encoded) not uploaded: the mail server refused ${refusedBefore} encoded bytes within the last 24 h`);
  }
  if (!state.transferOnly && (live || (hasExpress && !overHard && !state.overLimit))) {
    const way = live ? "live" : "mail-server";
    if (native && data.length > PHONE_LIVE_PROVEN && typeof peer.sendInlineFile === "function") {
      base.note = phoneSizeNote(data.length);
      if (previousPhoneNote !== base.note) log(`SEND-FILE ${id}: ${name}: ${base.note}`);
      state.phoneNote = base.note;
    }
    const unsent = mayLeave(job);
    step(way, envelope.length);
    try {
      if (native) {
        if (typeof peer.sendInlineFile !== "function") throw permanent("files cannot be sent on this connection (mesh start --via)");
        note("inline");
        log(`SEND-FILE ${id}: ${name} ${data.length} bytes inline to a phone app (${envelope.length} encoded), ${live ? "live" : "mail server"}`);
        const r = await peer.sendInlineFile(id, { name, data, fileType: inlineFileType(name) });
        const d = r?.delivery;
        if (d === "acked") return outcome(f, way, base);
        if (d === "offline") { noteMailTook(home, envelope.length); return { delivery: "mail-server", via: "mail-server", ...base }; }
        return { delivery: "unconfirmed", via: "live", ...base };
      }
      if (typeof peer.sendTextUntilAck !== "function") throw permanent("files cannot be sent on this connection (mesh start --via)");
      note("inline");
      log(`SEND-FILE ${id}: ${name} ${data.length} bytes inline (${envelope.length} encoded), ${live ? "live" : "mail server"}, id ${deliveryId}`);
      const r = await peer.sendTextUntilAck(id, envelope, {
        deliveryId,
        timeoutMs: cfg.inlineAckMs + Math.min(120_000, Math.ceil(envelope.length / 100)),
        retryIntervalMs: Math.max(cfg.inlineAckMs, Math.min(120_000, Math.ceil(envelope.length / 100))),
      });
      if (r?.delivery === "acked") return outcome(f, way, base);
      if (r?.delivery === "offline") noteMailTook(home, envelope.length); // the mail server stored it
      return { delivery: "mail-server", via: "mail-server", ...base };
    } catch (e) {
      if (e?.permanent) throw e;
      const msg = e?.message ?? String(e);
      // Network or server trouble: retried with back-off (and at once when the friend comes online).
      if (!tooLarge(e)) {
        throw new Error(live ? `the live send did not go through: ${msg}; trying again`
          : `the mail server did not take it: ${msg} (the upload broke off or the server did not answer); trying again`);
      }
      unsent(); // refused whole: nothing of this try is out there
      state.overLimit = true;
      noteMailRefused(home, envelope.length);
      log(`SEND-FILE ${id}: ${name} is over the mail server's limit (${msg})`);
      if (live) {
        // The friend looked online, but the SDK found no live session and posted the file to the
        // mail server, which refused it. Trying again while the friend stays "online" would upload
        // the same megabytes again and again: wait until the friend has been offline and is back.
        job.waitOnline = true;
        job.waitNextOnline = true;
        throw new Error(`the friend looked online, but the live send did not get through and the mail server refused it (over its limit, ${mb(data.length)}); kept until the friend is next online`);
      }
    }
  }
  if (overHard) {
    state.overLimit = true;
    if (native && online && state.transfer && !state.transfer.refused) {
      job.waitOnline = true;
      job.waitNextOnline = true;
      const reason = state.transfer.reason === "no-response" ? "the phone did not answer the file offer" : `the file transfer did not finish (${state.transfer.reason})`;
      throw new Error(`${reason}; not sent yet, waits for the friend to come online again`);
    }
  }

  // 3. Nothing took it. A transfer the friend's program refused while the friend is online (KILL,
  // e.g. over its size limit) is a refusal, not a network fault: tried once more, then given up,
  // instead of offered again for days. A lost connection keeps its retries.
  if (online && state.transfer?.refused) {
    state.refusals = (state.refusals ?? 0) + 1;
    if (state.refusals >= 2) throw permanent("the friend's program refused it (twice, while the friend was online)");
    throw new Error("the friend's program refused it; trying once more");
  }
  job.waitOnline = true;
  if (state.transferOnly) throw new Error("the file transfer did not finish; kept until the friend is online for a direct transfer");
  const why = overHard ? `too large for one message (${data.length} bytes)` : state.overLimit ? `over the mail server's limit (${data.length} bytes)`
    : !hasExpress ? "no mail server configured" : state.transfer?.reason ?? "not sent";
  throw new Error(`${why}; kept until the friend is online${native && !overHard ? ", then sent live" : " for a direct transfer"}`);
}
