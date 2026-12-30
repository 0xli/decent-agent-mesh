// files-withdraw.mjs — `mesh files` and `mesh withdraw <number>` (feedback#357), shared by the
// command line, `mesh mcp` and the daemon's outbox.
//
// Every send-file job gets a number (job.fileNo) when the daemon reads it. The counter lives in
// .outbox.state.json and only grows, so a number never points to another file.
//
// Listing only reads .outbox.state.json, as `mesh status` does. Withdrawing is a request line in
// outbox.jsonl, {"type":"withdraw","file":<number>,"ref":"…","until":<ms>}: the daemon alone
// decides, inside the same synchronous step that reads new lines, before it starts any job
// (outbox.mjs). It saves the decision and its answer in one write of .outbox.state.json, where
// the caller reads the answer. A request read after `until` is dropped, so a caller that gave up
// is never followed by a late withdrawal.
//
// Nothing here goes on the wire.
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const WITHDRAW = "withdraw";
export const RESTART_TO_USE = "restart the daemon to use this";
export const WITHDRAW_WAIT_MS = 10_000;
const GRACE_MS = 1_500; // after `until`: an answer the daemon decided just before it is on disk by now

export const isFileCmd = (cmd) => cmd?.type === "send-file" || cmd?.type === "file" || cmd?.type === "inline-file";
export const fileNameOf = (cmd) => String(cmd?.name || String(cmd?.path ?? "").split(/[\\/]/).pop() || "file").split(/[\\/]/).pop() || "file";

/** "3", "#3" or 3 -> 3; anything else -> null. */
export function parseFileNo(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? v : null;
  const m = /^#?(\d{1,15})$/.exec(String(v ?? "").trim());
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

const readText = (home, f) => { try { return readFileSync(join(home, f), "utf8"); } catch { return ""; } };
const readJson = (home, f) => { try { return JSON.parse(readText(home, f)); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** The size of a queued file: the daemon's copy, else the user's file. */
export function fileBytes(job) {
  if (Number.isFinite(job?.bytes)) return job.bytes;
  for (const p of [job?.file?.waiting, job?.cmd?.path]) {
    if (!p) continue;
    try { const st = statSync(String(p)); if (st.isFile()) return st.size; } catch {}
  }
  return null;
}

// One line per file, whatever a name holds.
const plain = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").trim();
export const shortId = (id) => { const s = plain(id); return s.length > 14 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s; };
const sizeText = (n) => n === null || n === undefined ? "size unknown" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`;
const whoText = (f) => plain(f.toName) || shortId(f.to);
const whatText = (f) => f.name ? ` (file ${f.number}: "${plain(f.name)}" -> ${whoText(f)})` : f.number ? ` (file ${f.number})` : "";

function friendsOf(home) { const l = readJson(home, "friends.json"); return Array.isArray(l) ? l.filter(Boolean) : []; }
const friendOf = (list, id) => list.find((f) => id && (f.pubkey === id || f.userid === id || f.address === id));

/** The files in the daemon's queue, oldest first. */
export function listFiles(home, { running = true } = {}) {
  const queue = readJson(home, ".outbox.state.json")?.queue;
  const friends = friendsOf(home);
  return (Array.isArray(queue) ? queue : []).filter((j) => isFileCmd(j?.cmd) && Number.isInteger(j.fileNo)).map((j) => {
    const to = String(j.cmd.to ?? "");
    const f = friendOf(friends, to);
    return {
      number: j.fileNo, to: f?.userid || f?.pubkey || to, toName: f?.name || null,
      name: fileNameOf(j.cmd), bytes: fileBytes(j),
      since: Number.isFinite(j.firstAt) ? new Date(j.firstAt).toISOString() : null,
      state: running && j.runningSince ? "going out" : "waiting",
    };
  });
}

function localTime(iso) {
  if (!iso) return "?";
  const d = new Date(iso), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const fileLine = (f) => `${f.number}  ${whoText(f)}  ${plain(f.name)}  ${sizeText(f.bytes)}  since ${localTime(f.since)}  ${f.state}`;

export const MAY_HAVE_LEFT = "an earlier try broke off, so the friend may have some or all of it";

/** The plain words for one answer of the daemon. */
export function withdrawText(a) {
  const what = whatText(a);
  switch (a.result) {
    case "withdrawn": return `withdrawn${what}${a.note ? `. Note: ${a.note}` : ""}`;
    case "going-out": return `already going out, not withdrawn${what}`;
    case "delivered": return `already delivered${what}`;
    case "mailbox": return `already delivered to the mailbox, can't be withdrawn${what}`;
    case "unconfirmed": return `already sent (not confirmed), can't be withdrawn${what}`;
    case "already-withdrawn": return `already withdrawn${what}`;
    case "given-up": return `already given up, not sent${what}${a.why ? `: ${plain(a.why)}` : ""}`;
    default: return `no such file${a.number ? ` ${a.number}` : ""}`;
  }
}

/**
 * Whether the running daemon can answer. Returns null, or the reason it cannot.
 * Right after a (re)start status.json may still be the previous daemon's: wait a little for the new one.
 */
export async function withdrawRefusal(home, { waitMs = 8_000 } = {}) {
  const end = Date.now() + waitMs;
  for (;;) {
    const s = readJson(home, "status.json");
    const lock = readJson(home, "peerd.host");
    const pid = lock?.pid && alive(lock.pid) ? lock.pid : Number(readText(home, "peerd.pid")) || 0;
    const holder = s?.pid ?? s?.host?.pid;
    const stale = pid && alive(pid) && (!s || (holder && holder !== pid) || s.online === false);
    if (stale) {
      if (Date.now() < end) { await sleep(100); continue; }
      return "the daemon is still starting; try again in a moment";
    }
    return Array.isArray(s?.commands) && s.commands.includes(WITHDRAW) ? null : RESTART_TO_USE;
  }
}

/** The record of a withdrawn file, by its send-file ref or outbox line. */
export function withdrawnFile(home, { ref, line, after = 0 }) {
  const l = readJson(home, ".outbox.state.json")?.withdrawn;
  if (!Array.isArray(l)) return null;
  return l.findLast((w) => (ref !== undefined ? w.ref === ref : w.line === line && w.at >= after)) ?? null;
}

/**
 * Ask the daemon to withdraw file `number`. Resolves to {result, withdrawn, message, …};
 * result "no-answer" when the daemon did not take the request in time.
 */
export async function requestWithdraw(home, number, { waitMs = WITHDRAW_WAIT_MS, graceMs = GRACE_MS, pollMs = 100 } = {}) {
  const n = parseFileNo(number);
  const done = (a) => ({ ...a, withdrawn: a.result === "withdrawn", message: a.message ?? withdrawText(a) });
  if (n === null) return done({ result: "no-such-file", number: null });
  const ref = randomBytes(8).toString("hex");
  const until = Date.now() + waitMs;
  appendFileSync(join(home, "outbox.jsonl"), JSON.stringify({ type: WITHDRAW, file: n, ref, until }) + "\n");
  for (;;) {
    const answers = readJson(home, ".outbox.state.json")?.answers;
    const a = Array.isArray(answers) ? answers.find((x) => x?.req === ref) : null;
    if (a) { const { req, ...rest } = a; return done(rest); }
    if (Date.now() > until + graceMs) {
      return done({ result: "no-answer", number: n, message: `the daemon did not answer in time, so the request expired (file ${n}); mesh files shows what still waits` });
    }
    await sleep(pollMs);
  }
}
