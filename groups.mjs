// Which friends are groups (a Beagle group, CarrierGroup), learned from what they send, the way
// the Android app does it (MainActivity.handleChatMessage → RuntimeData.rememberCarrierGroup).
//
// It matters for files (feedback#325): a group takes a file only as the offline file message
// ([u32 metaLen][meta][bytes], peer.sendFileViaExpress) and relays it to every member, at most
// 5 MiB whatever the plan. It has no file transfer, and an inline file reached the members as a
// JSON text. agentnet-v2 group/docs/GROUP_FILE_MESSAGE.md.
//
// Kept in <home>/groups.json, one entry per friend id (userid or pubkey):
//   { "since": iso, "how": "cgp1" | "relay" | "--group" }   a group
//   { "since": iso, "names": ["Note"] }                     one "Name: text [time]" seen, not a group yet
//   { "since": iso, "not": true }                           --no-group: never a group again from texts
// "CGP1 " counts at once; the "Name: text [time]" form only from two different names, because an
// agent writes "Note: backup done\n[2026-12-26 04:20:00]" too (decent-hq 12-26).

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The group relays a member's text as "<name>: <text>\n[YYYY-MM-DD HH:MM:SS]" (Android
// GroupRelayText.FORWARD_PREFIX + TRAILING_STAMP); an agent registered with it gets "CGP1 {…}".
const PAYMENT_LINK = "(?:solana|ethereum|bitcoin|bitcoincash|litecoin|dogecoin|lightning|tron|ton):\\S";
const FORWARD_PREFIX = new RegExp(`^(?!\\s*${PAYMENT_LINK})([^:\\n]{1,80}):(?!//)\\s*([\\s\\S]+)$`, "i");
const TRAILING_STAMP = /\n?\[(20\d{2}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}:\d{2})\]\s*$/;

/** How a text shows that its sender may be a group, or null. */
export function groupSign(text) {
  if (typeof text !== "string") return null;
  if (text.startsWith("CGP1 ")) return "cgp1";
  if (FORWARD_PREFIX.test(text) && TRAILING_STAMP.test(text)) return "relay";
  return null;
}

/** The member name of a relayed "Name: text [time]", or null. */
export function relayName(text) {
  if (groupSign(text) !== "relay") return null;
  return FORWARD_PREFIX.exec(text)[1].trim();
}

/** The whole message a group relays: the 5 MiB core cap less the 1 KiB the group adds to the
 *  meta (GROUP_FILE_MESSAGE.md). A Plus plan does not raise it. */
export const GROUP_MESSAGE_MAX = 5 * 1024 * 1024 - 1024;

/** The offline file message's size for this file (peer.sendFileViaExpress builds the same meta). */
export function groupMessageBytes(name, size, contentType = "application/octet-stream") {
  const meta = Buffer.byteLength(JSON.stringify({ type: "file", filename: name, contentType, size }), "utf-8");
  return 4 + meta + size;
}

/** The refusal for a file a group cannot take, or null when it fits. */
export function groupTooLarge(name, size, contentType, guessed = false) {
  if (groupMessageBytes(name, size, contentType) <= GROUP_MESSAGE_MAX) return null;
  return `too large for a group: ${(size / 1048576).toFixed(1)} MB, and a group takes files up to 5 MB (Plus too); not sent` +
    (guessed ? ". This friend was taken for a group from the messages it sent; if it is not one, send with --no-group (MCP send_file: group false)" : "");
}

const file = (home) => join(home, "groups.json");

export function knownGroups(home) {
  try { const g = JSON.parse(readFileSync(file(home), "utf-8")); return g && typeof g === "object" && !Array.isArray(g) ? g : {}; }
  catch { return {}; }
}

const entry = (g, id) => (id && Object.prototype.hasOwnProperty.call(g, id) ? g[id] : null);
const isGroupEntry = (e) => !!(e && e.how && !e.not);

function save(home, g) {
  const tmp = `${file(home)}.tmp`;
  writeFileSync(tmp, JSON.stringify(g, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file(home));
}

/** True when any of the ids (a friend's userid, its pubkey) is a known group. */
export function isKnownGroup(home, ...ids) {
  if (!home) return false;
  const g = knownGroups(home);
  return ids.some((id) => isGroupEntry(entry(g, id)));
}

/** True when the friend is a group only because of what it sent (not --group). */
export function isGuessedGroup(home, ...ids) {
  if (!home) return false;
  const g = knownGroups(home);
  return ids.some((id) => { const e = entry(g, id); return isGroupEntry(e) && e.how !== "--group"; }) &&
    !ids.some((id) => entry(g, id)?.how === "--group");
}

/** Remember a group; false when it was known already. --group also undoes an earlier --no-group;
 *  a sign in a text never does. */
export function rememberGroup(home, id, how) {
  if (!home || !id) return false;
  const g = knownGroups(home);
  const e = entry(g, id);
  if (isGroupEntry(e)) return false;
  if (e?.not && how !== "--group") return false;
  g[id] = { since: new Date().toISOString(), how };
  save(home, g);
  return true;
}

/** --no-group: this friend is not a group, now and against later texts. False when it already was so. */
export function forgetGroup(home, ...ids) {
  if (!home) return false;
  const g = knownGroups(home);
  let changed = false;
  for (const id of ids) {
    if (!id || entry(g, id)?.not) continue;
    g[id] = { since: new Date().toISOString(), not: true };
    changed = true;
  }
  if (changed) save(home, g);
  return changed;
}

/** A received text: "cgp1" or "relay" when it made the sender a known group now, else null.
 *  "CGP1 " counts at once; "Name: text [time]" once two different names came from the friend. */
export function noteGroupText(home, id, text) {
  if (!home || !id) return null;
  const sign = groupSign(text);
  if (!sign) return null;
  const g = knownGroups(home);
  const e = entry(g, id);
  if (isGroupEntry(e) || e?.not) return null;
  if (sign === "cgp1") return rememberGroup(home, id, "cgp1") ? "cgp1" : null;
  const name = relayName(text);
  const names = Array.isArray(e?.names) ? e.names : [];
  if (names.includes(name)) return null;
  if (names.length >= 1) {
    g[id] = { since: new Date().toISOString(), how: "relay" };
    save(home, g);
    return "relay";
  }
  g[id] = { since: e?.since ?? new Date().toISOString(), names: [name] };
  save(home, g);
  return null;
}
