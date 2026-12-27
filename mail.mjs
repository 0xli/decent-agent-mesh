// mail.mjs — mail from this identity's own address through Beagle Mail (`mesh mail send`, and `send_mail` in `mesh mcp`).
//
// The request is sealed here with this identity's key (<home>/peer.save) to Beagle Mail's public key, exactly as
// beagle-mail's scripts/beagle-send-mail.mjs does (copied into this package unchanged), and posted to its /send.
// Beagle Mail decides what matters: the address must be open for this key, the daily limit, Beagle Plus.
// The key is read for each send, zeroed afterwards, and never returned, printed or logged. Nothing here goes
// through the mesh daemon: no change to peerd, the wire format or the friend rules.
//
// <home>/mail.json (written by `mesh mail set`, or by hand):
//   { "from": ["rio@decent.network"], "rule": "optional text shown with the tool", "url": "optional Beagle Mail URL" }
// `from` lists the addresses opened for this identity; the first beagle.chat one is the default, else the first.
// `url` only for another Beagle Mail; without it (or with either of the two public addresses) the default is used.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readIdentity, sealRequest } from "./beagle-send-mail.mjs";

export const MAIL_FILE = "mail.json";
// sendmail.beagle.chat opens everywhere; the workers.dev address does not open in mainland China. Both reach
// the same service. The old one stays as a fallback when the new one gives no answer, and a mail.json that
// names it counts as the default.
export const MAIL_URL = "https://sendmail.beagle.chat";
export const MAIL_URL_OLD = "https://beagle-mail.beaglechat.workers.dev";
const ADDR = /^[^\s@<>(),;:"\[\]\\]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/i;
const MSG_IDS = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>(\s+<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>){0,30}$/; // = beagle-mail send.js
const MAX_RULE = 1000;

export const isMailAddress = (s) => typeof s === "string" && ADDR.test(s.trim());

/** mail.json -> { from, defaultFrom, rule, url }, null when there is none, { error } when it is unusable. */
export function readMailConfig(home) {
  const file = join(home, MAIL_FILE);
  if (!existsSync(file)) return null;
  let j;
  try { j = JSON.parse(readFileSync(file, "utf8")); } catch { return { error: `${file} is not valid JSON` }; }
  const from = Array.isArray(j?.from) ? j.from.map((a) => String(a).trim().toLowerCase()).filter(isMailAddress) : [];
  if (!from.length) return { error: `${file} lists no address in "from"` };
  let url = MAIL_URL, custom = false;
  if (j.url !== undefined) {
    let u;
    try { u = new URL(String(j.url)); if (u.protocol !== "https:" && u.hostname !== "127.0.0.1") throw 0; }
    catch { return { error: `${file}: "url" must be an https URL` }; }
    const given = u.href.replace(/\/$/, "");
    if (given !== MAIL_URL && given !== MAIL_URL_OLD) { url = given; custom = true; }
  }
  const rule = typeof j.rule === "string" && j.rule.trim() ? j.rule.trim().slice(0, MAX_RULE) : null;
  return { from: [...new Set(from)], defaultFrom: from.find((a) => a.endsWith("@beagle.chat")) ?? from[0], rule, url, custom,
    urls: custom ? [url] : [MAIL_URL, MAIL_URL_OLD] };
}

/** Write mail.json (temp file + rename). Returns the config as read back. */
export function writeMailConfig(home, { from, rule }) {
  const list = [...new Set((from ?? []).map((a) => String(a).trim().toLowerCase()))];
  const bad = list.filter((a) => !isMailAddress(a));
  if (!list.length || bad.length) throw new Error(bad.length ? `not a plain address: ${bad.join(", ")}` : "give at least one address");
  if (rule !== undefined && rule !== null && String(rule).length > MAX_RULE) throw new Error(`the rule is over ${MAX_RULE} characters`);
  const file = join(home, MAIL_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ from: list, ...(rule ? { rule: String(rule).trim() } : {}) }, null, 2) + "\n");
  renameSync(tmp, file);
  return readMailConfig(home);
}

/** The tool description: what it does, the addresses, and the owner's rule from mail.json, if any. */
export function mailToolDescription(cfg) {
  return [
    `Send one email from this identity's own mail address through Beagle Mail. \`from\` is one of ${cfg.from.join(", ")} (default ${cfg.defaultFrom}).`,
    "One recipient per call, plain text. To answer a mail, pass its Message-ID as `in_reply_to` and its References plus that id as `references`.",
    "Beagle Mail keeps the daily limit and says why if it refuses. The key stays on this machine; only a sealed request leaves it.",
    ...(cfg.rule ? [`RULE from the owner: ${cfg.rule}`] : []),
  ].join(" ");
}

/**
 * Send one mail. Returns { sent, from, to, messageId } or { error, status? }. Never throws for a refusal.
 * `cfg` from readMailConfig; `from` must be in cfg.from (default cfg.defaultFrom).
 */
export async function sendMail({ home, cfg, from, to, subject, text, inReplyTo, references, fetchImpl = fetch, timeoutMs = 20_000 }) {
  if (!cfg || cfg.error) return { error: cfg?.error ?? `no ${MAIL_FILE} in ${home}: run \`mesh mail set --from <your address>\` first` };
  const f = String(from ?? cfg.defaultFrom).trim().toLowerCase();
  if (!cfg.from.includes(f)) return { error: `\`from\` must be one of ${cfg.from.join(", ")} (${MAIL_FILE})` };
  if (!isMailAddress(to)) return { error: "`to` must be one plain email address (one recipient per call)" };
  if (typeof subject !== "string" || !subject.trim()) return { error: "empty subject" };
  if (/[\r\n]/.test(subject)) return { error: "the subject has a line break" };
  if (typeof text !== "string" || !text.trim()) return { error: "empty text" };
  const ids = {};
  for (const [k, name, v] of [["inReplyTo", "in_reply_to", inReplyTo], ["references", "references", references]]) {
    if (v === undefined || v === null || v === "") continue;
    const t = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : v;
    if (typeof t !== "string" || !MSG_IDS.test(t)) return { error: `\`${name}\` must be <message-id>, or several separated by spaces` };
    ids[k] = t;
  }
  // The address is chosen at /health, before anything is sent: the old address only when the new one gives no
  // answer. A /send is never repeated on another address (that could send the mail twice).
  let bridge, base, why;
  for (const u of cfg.urls ?? [cfg.url]) {
    try {
      const r = await fetchImpl(`${u}/health`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (r.status >= 500 || r.status >= 300 && r.status < 400) { why = `${new URL(u).host} answered ${r.status}`; continue; }
      bridge = (r.ok ? await r.json() : null)?.bridge?.userid; base = u;
      break;
    } catch (e) { why = e.message; }
  }
  if (!base) return { error: `Beagle Mail did not answer: ${why}; nothing was sent` };
  if (typeof bridge !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(bridge)) return { error: "Beagle Mail did not say its key (/health); nothing was sent" };
  let body, sk;
  try {
    sk = readIdentity(join(home, "peer.save"));
    body = sealRequest(sk, bridge, { from: f, ts: Date.now(), to: to.trim(), subject, text, ...ids });
  } catch { return { error: `no identity to sign with in ${home} (peer.save); nothing was sent` }; }
  finally { sk?.fill(0); }
  let res, out;
  try {
    res = await fetchImpl(`${base}/send`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    out = await res.json().catch(() => null);
  } catch (e) { return { error: `Beagle Mail did not answer: ${e.message}; the mail may or may not have gone out, check before sending again` }; }
  if (res.ok && out?.ok) return { sent: true, from: out.from ?? f, to: out.to ?? to.trim(), messageId: out.messageId ?? null };
  return { error: `not sent: ${out?.error ?? `Beagle Mail answered ${res.status}`}`, status: res.status };
}
