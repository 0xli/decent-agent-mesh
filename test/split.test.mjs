// split.mjs: long messages cut at line or sentence ends, never leaving closing
// punctuation at the start of a part (2026-12-21: a "(2/2) 。" part), never more
// than the byte limit, never inside a character, nothing lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitMessage, MAX_PART_BYTES } from "../split.mjs";

const B = (s) => Buffer.byteLength(s);
const body = (p) => p.replace(/^\(\d+\/\d+\) /, "");
const squash = (s) => s.replace(/\s+/g, "");
const CLOSING = /^[。．.，,、；;：:！!？?…‥）)］\]｝}〕〉》」』】’”›»]/u;
function check(text, max = MAX_PART_BYTES) {
  const parts = splitMessage(text, max);
  parts.forEach((p, i) => {
    assert.ok(B(body(p)) <= max, `part ${i + 1} is ${B(body(p))} bytes`);
    assert.ok(B(p) <= 1373, "with its (i/n) prefix it fits one Carrier message");
    assert.ok(!p.includes("�") && Buffer.from(p).toString() === p, "whole characters only");
    if (parts.length > 1) assert.match(p, new RegExp(`^\\(${i + 1}/${parts.length}\\) `));
  });
  assert.equal(squash(parts.map(body).join("")), squash(text), "nothing lost or added (whitespace at cuts aside)");
  return parts.map(body);
}

test("text that fits is one part, unchanged", () => {
  assert.deepEqual(splitMessage("hi"), ["hi"]);
  const t = "字".repeat(400);   // exactly 1200 bytes
  assert.deepEqual(splitMessage(t), [t]);
});

test("the 2026-12-21 case: 3 bytes over with a final 。 — no part is a lone 。", () => {
  let t = "抱歉，状态汇报应该主动发给你的。昨天到今天的进度：\n";
  while (B(t + "进度正常，今天继续。") <= MAX_PART_BYTES) t += "进度正常，今天继续。";
  while (B(t + "好。") <= MAX_PART_BYTES + 3) t += "好";
  t += "。";
  assert.ok(B(t) > MAX_PART_BYTES && B(t) - 3 <= MAX_PART_BYTES, "over the limit only by the final 。");
  const parts = check(t);
  assert.equal(parts.length, 2);
  for (const p of parts) {
    assert.doesNotMatch(p, CLOSING, `"${p.slice(0, 8)}" starts with closing punctuation`);
    assert.ok(p.replace(/[\s\p{P}]/gu, "").length > 0, "no part is punctuation only");
  }
  assert.match(parts[0], /。$/, "the first part ends at a sentence end");
});

test("a line break is the first choice, then a sentence end, then a clause mark or space", () => {
  const para = "第一段的内容在这里，有逗号，也有句号。".repeat(20);   // ~1140 bytes
  const lines = check(`${para}\n${para}`);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], para, "cut at the line break");

  const sentences = check("这是一句话，后面还有一句。".repeat(40));
  assert.ok(sentences.slice(0, -1).every((p) => p.endsWith("。")), "cut after 。");

  const en = check("This is a sentence, with a clause. ".repeat(60));
  assert.ok(en.slice(0, -1).every((p) => p.endsWith(".")), "cut after '. '");

  const clauses = check("没有句号的长句子，只有逗号".repeat(60));
  assert.ok(clauses.slice(0, -1).every((p) => p.endsWith("，")), "no sentence end: cut after a comma");
});

test("closing quotes and brackets stay with their sentence", () => {
  const parts = check("他说：「今天的工作已经完成了。」".repeat(50));
  for (const p of parts.slice(1)) assert.doesNotMatch(p, /^[」』）]/);
  assert.ok(parts.slice(0, -1).every((p) => p.endsWith("。」")));
});

test("no break anywhere: a hard cut, in whole characters", () => {
  const hex = "a".repeat(3000);
  assert.deepEqual(check(hex).map(B), [1200, 1200, 600]);
  const emoji = "😀".repeat(700);   // 4 bytes, a surrogate pair each
  assert.ok(check(emoji).every((p) => B(p) % 4 === 0));
});

test("fuzz: mixed scripts and punctuation always split cleanly", () => {
  const pieces = ["中文", "句子", "。", "，", "、", "！", "？", "」", "（注）", " ", "\n", "word", ". ", "😀", "…", "：", "abc"];
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  for (let k = 0; k < 300; k++) {
    let t = "";
    const len = 200 + rnd(1500);
    while (t.length < len) t += pieces[rnd(pieces.length)];
    const parts = check(t, 300 + rnd(900));
    // A part starts with closing punctuation only where the author's own line does (a cut at a
    // line break), or where the text left no other choice (a long run of punctuation).
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const p of parts.slice(1)) {
      if (!CLOSING.test(p)) continue;
      assert.ok(new RegExp(`\\n\\s*${esc(p.slice(0, 6))}`).test(t) || /[。，、！？」…：.,!?]{12,}/.test(t), `part starts "${p.slice(0, 6)}"`);
    }
  }
});
