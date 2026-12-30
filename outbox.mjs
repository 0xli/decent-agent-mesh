// outbox.mjs — the daemon's outbox pump.
//
// The agent appends one command per line to outbox.jsonl. The pump reads new
// lines into a queue (one job per line), runs each job, and records the result.
//
//   - A line is sent once. A job is retried only after an attempt has failed,
//     after a back-off (5 s, 10 s, 20 s … capped at 5 min); never on every tick.
//   - Lines to one recipient start in outbox order; different recipients run in
//     parallel, so one slow or offline friend never holds up anyone else. The
//     next line to the same recipient starts once the previous one has been in
//     flight pipelineAfterMs (3 s): by then it has left and is only waiting for
//     a confirmation (the SDK can wait 20 s for one). A friend request holds the
//     lines behind it until it has gone out. A job is never run twice at once.
//   - Every text job carries a deliveryId that is fixed when the line is read
//     and kept across retries and restarts, so a retry (or an SDK retransmit)
//     is recognised by the receiving SDK as the same message.
//   - Results: sent.jsonl (one line per finished job) and deadletter.jsonl
//     (jobs that can never succeed, or still fail after giveUpMs). A send's delivery is
//     acked, offline (stored on Express), unconfirmed+offline (live with no ACK, and a copy
//     stored on Express) or unconfirmed (live with no ACK, no Express copy).
//
// State lives in .outbox.state.json {cursor, queue}, written atomically.
// .outbox.cursor is still written (the number of lines read) for old tooling.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { diagCommand, notifyCommand } from "./commands.mjs";
import { dropWaitingCopy, dropWithdrawnCopy, mayHaveLeft, sendFileAnyWay } from "./files-send.mjs";
import { fileBytes, fileNameOf, isFileCmd, MAY_HAVE_LEFT, parseFileNo, WITHDRAW } from "./files-withdraw.mjs";

// The command types this outbox runs. The daemon writes them into status.json ("commands"), and
// the `mesh` command line refuses a type the running daemon does not list (an older daemon put
// an unknown type into deadletter.jsonl while the command line said "queued").
export const OUTBOX_COMMANDS = ["send", "friend", "accept", "file", "inline-file", "send-file", "diag", "notify", WITHDRAW];
const KEEP_WITHDRAWN = 500, KEEP_ANSWERS = 50; // records kept in .outbox.state.json
// The newest outbox of each home in this process (a mesh host starts an identity again): a late
// end of an older one's attempt must not write its old queue back over a withdrawal.
const owners = new Map();

export const OUTBOX_DEFAULTS = {
  tickMs: 1500,
  retryBaseMs: 5_000,
  retryMaxMs: 5 * 60_000,
  giveUpMs: 72 * 3600_000, // a line still failing after 3 days goes to deadletter.jsonl
  ackTimeoutMs: 20_000,    // live send to a friend that looks online: wait this long for its ACK
  ackRetryMs: 10_000,      // SDK retransmit interval (same deliveryId) inside that window
  pipelineAfterMs: 3_000,  // then the next line to the same recipient may start
  maxPerFriend: 4,         // jobs in flight per recipient
  maxParallel: 16,         // jobs in flight in all
};

// Errors no retry can fix: the job goes straight to deadletter.jsonl.
// (Bad address / userid, not a friend, oversized payload. An Express or network error is never here.)
const PERMANENT = /Not a friend|invalid base58|base58 value is required|must decode to|must be \d+ bytes|checksum mismatch|nospam must be|exceeds bulk limit|1\.\.1373 bytes|payload must be/i;

const permanent = (message) => Object.assign(new Error(message), { permanent: true });
const isJson = (s) => { try { JSON.parse(s); return true; } catch { return false; } };
const newDeliveryId = () => `${Date.now().toString(36)}-${randomBytes(9).toString("base64url")}`;

/**
 * Send one text to a friend and say what became of it: the delivery logic of the
 * outbox, also used by the session API (sessions.mjs). Throws when it should be
 * retried (or, with .permanent, never).
 */
export async function deliverText({ peer, to, text, deliveryId, hasExpress, cfg = OUTBOX_DEFAULTS, log = () => {} }) {
  if (!text) throw permanent("empty text");
  const f = peer.friends().find((x) => x.pubkey === to || x.userid === to);
  if (!f) throw permanent(`Not a friend: ${to}`);
  // Our request is out and the friend has never come online: a message now would be dropped by
  // the other side. Wait (with back-off) for the accept. (Not `acceptedAt`: some SDK paths mark a
  // friend online without setting it, and such a friend must still get Express mail later.)
  if (f.status === "requested") throw new Error("waiting for the friend to accept the request");
  const id = f.pubkey;
  if ((f.protoVersion ?? 0) >= 2) {
    // A JS peer that speaks the delivery envelope: we can ask for an ACK, and the receiving SDK
    // drops a second copy with the same deliveryId.
    if (f.status === "online") {
      try {
        const r = await peer.sendTextUntilAck(id, text, { deliveryId, timeoutMs: cfg.ackTimeoutMs, retryIntervalMs: cfg.ackRetryMs });
        // No ACK in time but the SDK left it on Express (peer 0.1.197 returns delivery "offline"):
        // stored, not received. Only an ACK is "acked".
        return r?.delivery === "offline" ? "offline" : "acked";
      } catch (e) {
        if (!hasExpress) throw e;
        log(`no ACK from ${id} within ${cfg.ackTimeoutMs / 1000}s (${e.message}); posting to Express`);
      }
    }
    if (!hasExpress) throw new Error("friend is offline and no Express node is configured");
    await peer.sendTextViaExpress(id, text, { deliveryId });
    return "offline";
  }
  // A Beagle phone app, a native group server, or a peer whose protocol version is not known yet:
  // the SDK picks live or Express itself, and waits for the transport ACK of a live send.
  const r = await peer.sendText(id, text, { deliveryId });
  const delivery = r?.delivery ?? "accepted";
  if (delivery !== "accepted") return delivery;
  // "accepted" = handed to a live session, but no transport ACK came back within the SDK's window.
  // A session that looks up and carries nothing loses every such message without a trace (a
  // tcp-only agent behind the relay bridge and a native friend, 2026-12-12), so this is reported as
  // unconfirmed and a copy goes to Express as well. The copy carries the same deliveryId: an SDK
  // receiver that reads the delivery envelope drops whichever copy comes second. A friend below
  // protocol 2 gets plain text either way (no id to de-duplicate on), so it may show the message
  // twice if the live copy did arrive and only its ACK was lost; a lost message is the worse failure.
  // Never retried: a retry would send the live copy again.
  if (!hasExpress) {
    log(`no transport ACK from ${id}; unconfirmed, and no Express node is configured for a copy`);
    return "unconfirmed";
  }
  try {
    await peer.sendTextViaExpress(id, text, { deliveryId });
    log(`no transport ACK from ${id}; unconfirmed, a copy was posted to Express`);
    return "unconfirmed+offline";
  } catch (e) {
    log(`no transport ACK from ${id}; unconfirmed, and the Express copy failed: ${e?.message ?? e}`);
    return "unconfirmed";
  }
}

/**
 * Fix where a first-ever outbox starts, now: the outbox.jsonl lines that exist at
 * this moment are history and are skipped; every line written after it is sent.
 * Daemons call this as they start, before `mesh start` returns (before they claim
 * peerd.pid), because the outbox itself may start much later (after the join, the
 * mailbox fallback, or a session's first poll) and would otherwise skip commands
 * written in between. Does nothing once the outbox has state.
 */
export function pinOutboxStart(home, log = () => {}) {
  const STATE = join(home, ".outbox.state.json"), CURSOR = join(home, ".outbox.cursor");
  if (existsSync(STATE) || existsSync(CURSOR)) return;
  let n = 0;
  try { n = readFileSync(join(home, "outbox.jsonl"), "utf8").split("\n").filter(Boolean).length; } catch {}
  const tmp = `${STATE}.tmp`;
  writeFileSync(tmp, JSON.stringify({ cursor: n, queue: [] }));
  renameSync(tmp, STATE);
  writeFileSync(CURSOR, String(n));
  log(`outbox: first run; ${n ? `the ${n} line(s) already in outbox.jsonl are history and are not sent; ` : ""}commands from line ${n} on are sent`);
}

/**
 * @param {object} o
 * @param {object} o.peer        a started @decentnetwork/peer Peer (or a test double)
 * @param {string} o.home        the agent directory (DECENT_PEER_HOME)
 * @param {boolean} o.hasExpress whether the peer was created with Express nodes
 * @param {(s:string)=>string} [o.toUserid] address -> userid (identity for anything else)
 * @param {(m:string)=>void} [o.log]
 * @param {string} [o.name]      agent name, for the default friend-request hello
 */
export function createOutbox({ peer, home, hasExpress, toUserid = (s) => s, log = () => {}, name = "agent", ...overrides }) {
  const cfg = { ...OUTBOX_DEFAULTS, ...overrides };
  const P = (f) => join(home, f);
  const OUTBOX = P("outbox.jsonl");
  const STATE = P(".outbox.state.json");
  const CURSOR = P(".outbox.cursor");
  const iso = () => new Date().toISOString();
  const running = new Set(); // jobs with an attempt in progress
  let timer, holdTimer, unsaved = false;
  const leftOver = [];

  function readLines() {
    if (!existsSync(OUTBOX)) return [];
    const parts = readFileSync(OUTBOX, "utf8").split("\n");
    const tail = parts.pop(); // "" when the file ends with a newline
    const lines = parts.filter(Boolean);
    // A last line without "\n" counts only if it is complete JSON; a half-written one waits.
    if (tail && isJson(tail)) lines.push(tail);
    return lines;
  }

  function load() {
    if (existsSync(STATE)) {
      try {
        const s = JSON.parse(readFileSync(STATE, "utf8"));
        if (Number.isInteger(s.cursor) && Array.isArray(s.queue)) {
          for (const j of s.queue) { delete j.runningSince; if (isFileCmd(j.cmd)) j.mayHaveLeft = mayHaveLeft(j); }
          return s;
        }
      } catch (e) { log(`outbox: ${STATE} unreadable (${e.message}); rebuilding from .outbox.cursor`); }
    }
    // Upgrade from 0.1.x (only a cursor was kept), or the first run ever: a fresh
    // outbox skips history that existed before the daemon did.
    const n = readLines().length;
    let cursor = n;
    if (existsSync(CURSOR)) cursor = Math.min(Math.max(0, Number(readFileSync(CURSOR, "utf8")) || 0), n);
    else if (n) log(`outbox: first run; the ${n} line(s) already in outbox.jsonl are history and are not sent`);
    return { cursor, queue: [] };
  }

  const state = load();
  const me = {};
  owners.set(STATE, me);
  const jsonl = (f) => { try { return readFileSync(P(f), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

  // The next file number. With no counter in the state, go on after the highest one on record.
  function nextFileNo() {
    if (!Number.isInteger(state.fileSeq)) {
      state.fileSeq = 0;
      for (const x of [...jsonl("sent.jsonl"), ...jsonl("deadletter.jsonl"), ...state.queue, ...(state.withdrawn ?? [])]) {
        if (Number.isInteger(x?.fileNo) && x.fileNo > state.fileSeq) state.fileSeq = x.fileNo;
      }
    }
    return ++state.fileSeq;
  }
  for (const j of state.queue) if (isFileCmd(j.cmd) && !Number.isInteger(j.fileNo)) j.fileNo = nextFileNo();

  function save() {
    if (owners.get(STATE) !== me) return;
    const tmp = `${STATE}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, STATE);
    writeFileSync(CURSOR, String(state.cursor));
  }
  save();

  // The old "file" / "inline-file" lines, still written by hand, run as send-file (0.4.11): the
  // same waiting, outcome and notes. Before, they counted as done once the offer left, and a
  // receiver that never answered left the agent believing the file had gone (feedback#315).
  const asSendFile = (cmd) => cmd.type === "file" || cmd.type === "inline-file" ? { ...cmd, type: "send-file", as: cmd.type } : cmd;
  const userOf = (cmd) => { try { return toUserid(String(cmd.to ?? "")); } catch { return String(cmd.to ?? ""); } };
  // A push banner and a diag snapshot never wait behind texts to the same friend (a backing-off
  // send to an offline friend would hold them), so they get their own lane.
  // Files to a friend have their own lane too: a transfer can take minutes, and texts must not wait for it.
  const keyOf = (cmd) => cmd.type === "notify" ? `notify:${userOf(cmd)}` : cmd.type === "send-file" ? `file:${userOf(cmd)}` : cmd.type === "diag" ? "diag" : userOf(cmd);
  const label = (job) => `line ${job.line} ${job.cmd.type} -> ${job.cmd.to}`;

  function deadLetter(entry, error) {
    appendFileSync(P("deadletter.jsonl"), JSON.stringify({ ts: iso(), ...entry, error }) + "\n");
    log(`DEAD-LETTER line ${entry.line}: ${error}`);
  }

  // New lines -> jobs. Synchronous, so two ticks can never read the same line twice.
  function ingest() {
    const lines = readLines();
    let changed = false;
    if (state.cursor > lines.length) {
      // Truncated or rotated: what was below the cursor was already read. Do NOT go back to 0
      // (that replayed a whole outbox once: 141 duplicates).
      log(`outbox shrank to ${lines.length} lines (cursor was ${state.cursor}); continuing from its end`);
      state.cursor = lines.length;
      changed = true;
    }
    const copies = [];
    for (; state.cursor < lines.length; state.cursor++) {
      changed = true;
      const line = state.cursor;
      let cmd;
      try { cmd = JSON.parse(lines[line]); } catch { deadLetter({ line, raw: lines[line] }, "not valid JSON"); continue; }
      if (!cmd || typeof cmd !== "object") { deadLetter({ line, raw: lines[line] }, "not a command object"); continue; }
      // Decided here, in the same synchronous step that reads the lines and before tick() starts
      // any job: a file is either withdrawn or started, never both.
      if (cmd.type === WITHDRAW) { const copy = withdraw(cmd, line); if (copy) copies.push(copy); continue; }
      cmd = asSendFile(cmd);
      const job = { line, cmd, key: keyOf(cmd), attempts: 0, firstAt: Date.now(), nextAt: 0 };
      if (cmd.type === "send" || cmd.type === "send-file") job.deliveryId = newDeliveryId();
      if (cmd.type === "send-file") { job.fileNo = nextFileNo(); job.mayHaveLeft = false; }
      state.queue.push(job);
      log(`QUEUED ${label(job)}`);
    }
    leftOver.push(...copies);
    if (changed) unsaved = true;
    if (unsaved) { save(); unsaved = false; }
    for (const c of leftOver.splice(0)) removeCopy(c); // only once the withdrawal is on disk
  }

  function removeCopy(w) {
    if (!w.copy) return;
    dropWithdrawnCopy(home, w.copy, { original: w.original, inUse: state.queue.flatMap((j) => [j.file?.waiting, j.cmd?.path]) });
    delete w.copy; delete w.original; // forgotten at the next save
  }

  // `mesh withdraw <number>`: take a file that is not going out off the queue. Returns the record
  // whose copy is to be removed after the save.
  function withdraw(cmd, line) {
    const n = parseFileNo(cmd.file);
    if (Number.isFinite(cmd.until) && Date.now() > cmd.until) { log(`WITHDRAW line ${line}: request for file ${cmd.file} came too late; dropped`); return null; }
    const nameOf = (to) => {
      try { const u = userOf({ to }); return peer.friends().find((x) => x.pubkey === u || x.userid === u)?.name || null; } catch { return null; }
    };
    const answer = (result, f = {}) => {
      const a = { req: typeof cmd.ref === "string" ? cmd.ref : null, result, number: n,
        ...(f.name !== undefined ? { to: f.to ?? null, toName: nameOf(f.to), name: f.name, bytes: f.bytes ?? null } : {}),
        ...(f.note ? { note: f.note } : {}), ...(f.why ? { why: f.why } : {}) };
      state.answers = [...(state.answers ?? []), a].slice(-KEEP_ANSWERS);
      log(`WITHDRAW file ${n ?? cmd.file}: ${result}`);
    };
    if (n === null) { answer("no-such-file"); return null; }
    const finished = (r) => answer(r.delivery === "mail-server" || r.delivery === "sent-to-group" ? "mailbox" : r.delivery === "unconfirmed" ? "unconfirmed" : "delivered",
      { to: r.to, name: r.name ?? "file", bytes: r.bytes });
    const receipt = () => jsonl("sent.jsonl").findLast((x) => x.fileNo === n && x.type === "send-file");
    const job = state.queue.find((j) => j.fileNo === n && isFileCmd(j.cmd));
    if (job) {
      const f = { to: String(job.cmd.to ?? ""), name: fileNameOf(job.cmd), bytes: fileBytes(job) };
      if (running.has(job)) { answer("going-out", f); return null; }
      // The daemon stopped between writing the receipt and saving the queue: it went out.
      const r = job.attempts ? receipt() : null;
      if (r) { finished(r); return null; }
      state.queue.splice(state.queue.indexOf(job), 1);
      const w = { fileNo: n, line: job.line, ...(job.cmd.ref ? { ref: job.cmd.ref } : {}), ...f, at: Date.now(),
        ...(job.file?.waiting ? { copy: job.file.waiting, original: job.cmd.path } : {}) };
      state.withdrawn = [...(state.withdrawn ?? []), w].slice(-KEEP_WITHDRAWN);
      answer("withdrawn", { ...f, ...(mayHaveLeft(job) ? { note: MAY_HAVE_LEFT } : {}) });
      return w;
    }
    const w = (state.withdrawn ?? []).find((x) => x.fileNo === n);
    if (w) { answer("already-withdrawn", w); return null; }
    const r = receipt();
    if (r) { finished(r); return null; }
    const d = jsonl("deadletter.jsonl").findLast((x) => x.fileNo === n);
    if (d) { answer("given-up", { to: d.cmd?.to, name: fileNameOf(d.cmd), why: d.error }); return null; }
    answer("no-such-file");
    return null;
  }
  // A withdrawal saved just before the daemon stopped: its copy goes now.
  for (const w of state.withdrawn ?? []) removeCopy(w);

  const sendText = (to, text, deliveryId) => deliverText({ peer, to, text, deliveryId, hasExpress, cfg, log });

  async function execute(job) {
    const { cmd } = job;
    switch (cmd.type) {
      case "send":
        return sendText(job.key, typeof cmd.text === "string" ? cmd.text : String(cmd.text ?? ""), job.deliveryId);
      case "friend":
        await peer.sendFriendRequest(cmd.to, cmd.hello ?? `hello from ${name}`);
        return "dispatched";
      case "accept":
        await peer.acceptFriendRequest(job.key);
        return "accepted";
      case "file":
      case "inline-file":
        // Queued by a daemon before 0.4.11: run it the new way now.
        job.cmd = asSendFile(cmd);
        job.deliveryId ??= newDeliveryId();
        return sendFileAnyWay({ peer, cmd: job.cmd, job, to: userOf(job.cmd), hasExpress, home, cfg: cfg.sendFile, log, progress: save });
      case "send-file":
        return sendFileAnyWay({ peer, cmd, job, to: userOf(cmd), hasExpress, home, cfg: cfg.sendFile, log, progress: save });
      case "diag":
        return diagCommand({ peer, home, cmd, log });
      case "notify":
        return notifyCommand({ peer, cmd, log });
      default:
        throw permanent(`unknown command type "${cmd.type}"`);
    }
  }

  const backoff = (attempt) =>
    Math.round(Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4));

  const drop = (job) => { const i = state.queue.indexOf(job); if (i >= 0) state.queue.splice(i, 1); dropWaitingCopy(job); };

  // A file whose result comes after the command stopped waiting (cmd.wait s, default 20): the
  // agent is told in its own inbox, or it would never learn that the file was sent or given up.
  function lateFileNotice(job, text, note) {
    if (job.cmd.type !== "send-file") return;
    // A hand-written outbox line has no command waiting for its result: always told.
    const waited = job.cmd.as ? 0 : (Number.isFinite(Number(job.cmd.wait)) ? Number(job.cmd.wait) : 20) * 1000 + 5000;
    if (Date.now() - job.firstAt < waited) return;
    let who = String(job.cmd.to);
    try { const f = peer.friends().find((x) => x.pubkey === userOf(job.cmd) || x.userid === userOf(job.cmd)); if (f?.name) who = `${f.name} ${who}`; } catch {}
    const name = String(job.cmd.name || String(job.cmd.path ?? "").split(/[\\/]/).pop() || "file");
    const mins = Math.max(1, Math.round((Date.now() - job.firstAt) / 60_000));
    try {
      appendFileSync(P("inbox.jsonl"), JSON.stringify({ ts: iso(), from: "mesh", via: "local",
        text: `[mesh] ${text.replace("%f", `"${name}" -> ${who}`)}${note ? `. ${note}` : ""} (${mins} min after ${job.cmd.as ? `your outbox "${job.cmd.as}" line` : "mesh send-file"}; a note from your own mesh daemon, not a message from a friend)` }) + "\n");
    } catch (e) { log(`inbox note failed: ${e.message}`); }
  }

  async function run(job) {
    running.add(job);
    job.attempts += 1;
    job.lastAttemptAt = Date.now();
    job.runningSince = job.lastAttemptAt; // mesh status: "sending now", not "not tried yet"
    try { save(); } catch {}
    log(`ATTEMPT ${job.attempts} ${label(job)}`);
    try {
      const result = await execute(job);
      // A text job returns the delivery; a send-file job {delivery, via, name, bytes, sha256, …}.
      const { delivery, ...extra } = result && typeof result === "object" ? result : { delivery: result };
      drop(job);
      const receipt = { ts: iso(), line: job.line, type: job.cmd.type, to: job.cmd.to, delivery, ...extra, attempts: job.attempts };
      if (job.deliveryId) receipt.deliveryId = job.deliveryId;
      if (job.cmd.ref) receipt.ref = job.cmd.ref;
      if (job.cmd.as) receipt.as = job.cmd.as;
      if (job.file?.tried?.length) receipt.tried = job.file.tried;
      if (job.fileNo) receipt.fileNo = job.fileNo;
      appendFileSync(P("sent.jsonl"), JSON.stringify(receipt) + "\n");
      lateFileNotice(job, delivery === "received" ? `received: %f, ${extra.via === "transfer" ? "by direct transfer" : `their client confirmed it (${extra.via})`}`
        : delivery === "mail-server" ? "left on the mail server: %f; not received yet, the friend picks it up when back online"
        : delivery === "sent-to-group" ? "sent to the group: %f is on the mail server; the group relays it to its members (no member has confirmed it)"
        : delivery === "delivered" ? `delivered (kept: unconfirmed): %f; their program confirmed every byte (${extra.via === "transfer" ? "direct transfer" : extra.via}). Saved for certain only if it runs agent-mesh 0.4.5 or later, or a current agentnet / beagle: ask them to confirm`
        : `sent live but not confirmed: %f`, delivery === "received" ? undefined : extra.note);
      const what = job.cmd.type === "send" ? `: ${String(job.cmd.text).slice(0, 80)}` : "";
      log(`SENT ${label(job)} [${delivery}]${what}`);
    } catch (e) {
      const msg = e?.message ?? String(e);
      job.lastError = msg;
      if (e?.permanent || PERMANENT.test(msg)) {
        drop(job);
        deadLetter({ line: job.line, cmd: job.cmd, attempts: job.attempts, ...(job.cmd.ref ? { ref: job.cmd.ref } : {}), ...(job.fileNo ? { fileNo: job.fileNo } : {}) }, msg);
        lateFileNotice(job, `NOT sent: %f: ${msg}`);
      } else if (Date.now() - job.firstAt >= cfg.giveUpMs) {
        drop(job);
        deadLetter({ line: job.line, cmd: job.cmd, attempts: job.attempts, ...(job.cmd.ref ? { ref: job.cmd.ref } : {}), ...(job.fileNo ? { fileNo: job.fileNo } : {}) }, `gave up after ${job.attempts} attempts: ${msg}`);
        lateFileNotice(job, `NOT sent: %f: gave up after ${job.attempts} attempts: ${msg}`);
      } else {
        const wait = backoff(job.attempts);
        job.nextAt = Date.now() + wait;
        // An outbox "file" line: nobody waits on a command for it, so say once that it has not gone.
        if (job.cmd.as && !job.toldWaiting) {
          job.toldWaiting = true;
          lateFileNotice(job, `not sent yet: %f: ${msg}; still trying (for up to ${Math.round(cfg.giveUpMs / 3600_000)} h), and another note when it ends`);
        }
        log(`RETRY ${label(job)} in ${(wait / 1000).toFixed(1)}s${job.waitOnline ? " or when the friend comes online" : ""} (attempt ${job.attempts} failed: ${msg})`);
      }
    } finally {
      running.delete(job);
      delete job.runningSince;
      save();
    }
  }

  function tick() {
    if (owners.get(STATE) !== me) return;
    try { ingest(); } catch (e) { log(`outbox read failed: ${e.message}`); }
    const now = Date.now();
    const perKey = new Map();
    for (const job of running) perKey.set(job.key, (perKey.get(job.key) ?? 0) + 1);
    let total = running.size;
    const held = new Set(); // recipients whose next line must wait this tick
    // A file kept for a friend that was offline goes the moment the friend is online.
    let onlineNow = null;
    const isOnline = (key) => {
      if (!onlineNow) { onlineNow = new Set(); try { for (const f of peer.friends()) if (f.status === "online") { onlineNow.add(f.pubkey); if (f.userid) onlineNow.add(f.userid); } } catch {} }
      return onlineNow.has(key);
    };
    for (const job of state.queue) {
      if (held.has(job.key)) continue;
      if (running.has(job)) {
        // Later lines to this recipient wait unless this is a text past its first seconds (then it
        // is only waiting for a confirmation). A friend request always holds them: the friend
        // record a send needs exists only once the request has gone out.
        if (job.cmd.type !== "send" || now - job.lastAttemptAt < cfg.pipelineAfterMs || perKey.get(job.key) >= cfg.maxPerFriend) held.add(job.key);
        continue;
      }
      let wake = job.waitOnline && !job.friendWasOnline && isOnline(userOf(job.cmd));
      // A file whose live try found no live session (the mail server refused the fallback) waits
      // for the friend's NEXT time online: seen offline, then online. No back-off retries meanwhile.
      if (job.waitNextOnline) {
        const on = isOnline(userOf(job.cmd));
        if (!on) job.sawOffline = true;
        wake = on && job.sawOffline === true;
      }
      // At most one new start per recipient per tick; a backing-off line holds the rest. A file
      // that only waits for the friend to come online does not: a later, smaller file can still
      // go through the mail server meanwhile.
      if (!(job.cmd.type === "send-file" && job.waitOnline && !wake)) held.add(job.key);
      if (((job.nextAt > now || job.waitNextOnline) && !wake) || total >= cfg.maxParallel) continue;
      if (wake) log(`WAKE ${label(job)}: the friend is online`);
      total += 1;
      perKey.set(job.key, (perKey.get(job.key) ?? 0) + 1);
      void run(job);
    }
  }

  // Before start() (the daemon is still joining): answer withdraw requests, send nothing.
  function serve() {
    if (timer || owners.get(STATE) !== me) return;
    try {
      const asked = readLines().slice(state.cursor).some((l) => { if (!l.includes(WITHDRAW)) return false; try { return JSON.parse(l)?.type === WITHDRAW; } catch { return false; } });
      if (asked || unsaved) ingest();
    } catch (e) { log(`outbox read failed: ${e.message}`); }
  }

  return {
    start() { clearInterval(holdTimer); holdTimer = undefined; if (!timer) { tick(); timer = setInterval(tick, cfg.tickMs); } },
    hold() { if (!timer && !holdTimer) { serve(); holdTimer = setInterval(serve, cfg.tickMs); } },
    stop() { clearInterval(timer); timer = undefined; clearInterval(holdTimer); holdTimer = undefined; },
    tick,
    pending: () => state.queue.map((j) => ({ ...j })),
    commands: OUTBOX_COMMANDS,
    running: () => [...running].map((j) => j.line),
  };
}

// One line for `mesh status`: what became of the text messages sent in the last 24 h. An unconfirmed
// send went to a live session and no ACK came back; "+offline" means a copy is also stored on Express.
// Today's files for `mesh status`: "received" (a phone app kept it) is never mixed with
// "delivered" (an agent's program confirmed it; kept unconfirmed).
export function fileSummary(text, now = Date.now()) {
  const n = {};
  for (const l of String(text ?? "").split("\n")) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (!r || r.type !== "send-file" || !(now - Date.parse(r.ts) < 24 * 3600_000)) continue;
    n[r.delivery] = (n[r.delivery] ?? 0) + 1;
  }
  const parts = [];
  if (n.received) parts.push(`${n.received} received (phone app, kept)`);
  if (n.delivered) parts.push(`${n.delivered} DELIVERED, kept unconfirmed (agents: ask them)`);
  if (n["mail-server"]) parts.push(`${n["mail-server"]} on the mail server`);
  if (n["sent-to-group"]) parts.push(`${n["sent-to-group"]} sent to a group`);
  if (n.unconfirmed) parts.push(`${n.unconfirmed} UNCONFIRMED`);
  for (const [k, v] of Object.entries(n)) if (!["received", "delivered", "mail-server", "sent-to-group", "unconfirmed"].includes(k)) parts.push(`${v} ${k}`);
  return parts.length ? `${parts.join(", ")} (24 h)` : "";
}

export function sentSummary(text, now = Date.now()) {
  const n = {};
  for (const l of String(text ?? "").split("\n")) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (!r || r.type !== "send" || !(now - Date.parse(r.ts) < 24 * 3600_000)) continue;
    n[r.delivery] = (n[r.delivery] ?? 0) + 1;
  }
  const total = Object.values(n).reduce((a, b) => a + b, 0);
  if (!total) return "";
  const unconf = (n.unconfirmed ?? 0) + (n["unconfirmed+offline"] ?? 0) + (n.accepted ?? 0);
  const parts = [];
  if (n.acked) parts.push(`${n.acked} acked`);
  if (n.offline) parts.push(`${n.offline} offline (on Express)`);
  if (unconf) parts.push(`${unconf} UNCONFIRMED${n["unconfirmed+offline"] ? ` (${n["unconfirmed+offline"]} with a copy on Express)` : ""}`);
  for (const [k, v] of Object.entries(n)) if (!["acked", "offline", "unconfirmed", "unconfirmed+offline", "accepted"].includes(k)) parts.push(`${v} ${k}`);
  return `${total} text(s) in 24 h: ${parts.join(", ")}`;
}
