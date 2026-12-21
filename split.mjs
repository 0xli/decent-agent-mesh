// split.mjs — cut a long message into parts that fit one Carrier message
// (1373 bytes; parts of at most 1200 bytes leave room for the "(i/n) " prefix).
// Used by `mesh send` and the MCP send tool.
//
// Where a part ends, best first, in the last two thirds of the part:
//   1. at a line break,
//   2. after a sentence end (。！？!?… and . ! ? followed by a space), with any
//      closing quote or bracket that follows it,
//   3. after a clause mark (，、；：, ; :) or at a space,
//   4. anywhere, as a last resort (never inside a character: whole code points).
// A part never starts with closing punctuation (05:23:54Z 2026-12-21: a part that
// was only "。", because the text was 3 bytes over the limit and the cut fell
// right before its last full stop): such a cut moves back.
export const MAX_PART_BYTES = 1200;

// Marks that close something and so must stay on the line before them.
// (ASCII quotes are left out: " and ' open a quote as often as they close one.)
const NO_START = new Set([..."。．.，,、；;：:！!？?…‥）)］]｝}〕〉》」』】〙〗〟’”›»ー〜～・·%％"]);
const SENTENCE_END = new Set([..."。！？!?…"]);
const ASCII_SENTENCE_END = new Set([...".!?"]);
const CLOSERS = new Set([..."）)］]｝}〕〉》」』】〙〗〟’”\"'›»"]);
const CLAUSE = new Set([..."，,、；;：:"]);

const bytes = (s) => Buffer.byteLength(s);

/** Cut points (index into `cps`, the code points: the part is cps[0..i)) by preference. */
function bestCut(cps, limit, minAt) {
  // What the next part starts with: the first character after the cut that is not a space
  // (leading spaces are dropped).
  const next = (i) => { while (i < cps.length && /\s/.test(cps[i])) i++; return cps[i]; };
  const ok = (i) => i >= minAt && i < cps.length && !NO_START.has(next(i));
  const pick = (test) => { for (let i = limit; i >= minAt; i--) if (ok(i) && test(i)) return i; return -1; };
  // 1. a line break: the part ends before it, the next one starts after it.
  for (let i = limit; i >= minAt; i--) if (cps[i] === "\n") return i;
  // 2. after a sentence end and its closers.
  let c = pick((i) => {
    let j = i - 1;
    while (j >= 0 && CLOSERS.has(cps[j])) j--;
    if (j < 0) return false;
    if (SENTENCE_END.has(cps[j])) return true;
    return ASCII_SENTENCE_END.has(cps[j]) && /\s/.test(cps[i]);
  });
  if (c > 0) return c;
  // 3. after a clause mark, or at a space.
  c = pick((i) => CLAUSE.has(cps[i - 1]) || /\s/.test(cps[i]));
  if (c > 0) return c;
  // 4. anywhere that does not leave closing punctuation at the start of the next part.
  c = pick(() => true);
  return c > 0 ? c : limit;
}

/**
 * Split `text` into parts of at most `max` bytes each (UTF-8). Text that fits is
 * one part, unchanged. Several parts come back numbered "(i/n) ...".
 */
export function splitMessage(text, max = MAX_PART_BYTES) {
  text = String(text ?? "");
  if (bytes(text) <= max) return [text];
  const parts = [];
  let cps = [...text];
  while (bytes(cps.join("")) > max) {
    // The longest prefix that fits, in whole code points.
    let limit = 0, size = 0;
    while (limit < cps.length && size + bytes(cps[limit]) <= max) size += bytes(cps[limit++]);
    // Prefer a natural break in the last two thirds of what fits.
    const cut = bestCut(cps, limit, Math.max(1, Math.floor(limit / 3)));
    parts.push(cps.slice(0, cut).join("").trimEnd());
    cps = cps.slice(cut);
    while (cps.length && /\s/.test(cps[0])) cps.shift();
  }
  if (cps.length) parts.push(cps.join(""));
  const kept = parts.filter((p) => p.length);
  return kept.length === 1 ? kept : kept.map((p, i) => `(${i + 1}/${kept.length}) ${p}`);
}
