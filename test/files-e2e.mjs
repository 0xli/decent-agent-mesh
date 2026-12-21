#!/usr/bin/env node
// Live check of the commands ported from the old skill peerd (commands.mjs), with the real
// SDK on the public network:  node test/files-e2e.mjs [scratch-dir]   (npm run test:files)
//
// One mesh host runs alpha and beta (fresh throwaway identities); beta auto-accepts alpha.
//   - canary: alpha sends MESH-CANARY-REQ to beta; the ACK lands in alpha's canary.jsonl,
//     and neither inbox has canary traffic,
//   - inline-file and file (transfer) from alpha arrive in beta's downloads/ with the inbox line,
//   - diag writes alpha's diag.json,
//   - a file command to a path that does not exist goes to deadletter.jsonl,
//   - a picture sent as text the way a Beagle group relays it ("Name: {"fileName":…,"data":…}")
//     lands in beta's downloads/, and beta's inbox has the short line, not the base64.
// (notify is not run live: it would call the real push gateway.)
// Never touches ~/.decent-peer*; stops the host it starts.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "mesh-files-")));
if (ROOT.startsWith(join(process.env.HOME ?? "/nonexistent", ".decent-peer"))) throw new Error("refusing to use ~/.decent-peer*");
mkdirSync(ROOT, { recursive: true });
const HOST = join(ROOT, "host");
const RUN = Date.now().toString(36);
const t0 = Date.now();
const say = (m) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const jsonl = (f) => read(f).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
async function until(what, cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await cond(); if (v) return v; await sleep(500); }
  throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
}
const ENV = { ...process.env, MESH_HOST_DIR: HOST, DECENT_EXPRESS_PUSH_REGISTER: "0" };
delete ENV.DECENT_PEER_HOME; delete ENV.MESH_ID;
const mesh = (...args) => execFileSync(process.execPath, [join(REPO, "mesh"), ...args], { env: ENV, encoding: "utf8" }).trim();
const id = (name) => { const home = join(ROOT, name); return { name, home, f: (x) => join(home, x) }; };
const alpha = id("alpha"), beta = id("beta");
const status = (a) => { try { return JSON.parse(read(a.f("status.json"))); } catch { return null; } };
const friendOf = (a, u) => { try { return JSON.parse(read(a.f("friends.json"))).find((f) => f.pubkey === u); } catch { return undefined; } };
const put = (a, cmd) => appendFileSync(a.f("outbox.jsonl"), JSON.stringify(cmd) + "\n");
const checks = [];
const check = (name, ok) => { checks.push([name, !!ok]); say(`${ok ? "PASS" : "FAIL"}  ${name}`); };

async function main() {
  say(`scratch ${ROOT}; run ${RUN}`);
  for (const a of [alpha, beta]) say(mesh("host", "add", a.name, "--home", a.home).split("\n")[0]);
  writeFileSync(beta.f("allow.txt"), "");
  say(mesh("host", "start").split("\n")[0]);
  for (const a of [alpha, beta]) {
    const s = await until(`${a.name} to join`, () => { const s = status(a); return s?.joined ? s : null; }, 240_000);
    a.userid = s.userid; a.address = s.address;
    say(`${a.name}: joined`);
  }
  writeFileSync(beta.f("allow.txt"), alpha.userid + "\n");
  mesh("--id", "alpha", "friend", beta.address, `hi ${RUN}`);
  await until("alpha and beta to be online friends", () => friendOf(alpha, beta.userid)?.status === "online" && friendOf(beta, alpha.userid)?.status === "online", 240_000);
  say("alpha <-> beta: online friends");

  // canary
  put(alpha, { type: "send", to: beta.userid, text: `MESH-CANARY-REQ ${RUN}` });
  const ack = await until("the canary ACK in alpha's canary.jsonl", () => jsonl(alpha.f("canary.jsonl")).find((c) => c.ack === RUN), 120_000);
  check(`canary answered by beta (${ack.from === beta.userid ? "from beta" : "from someone else"})`, ack.from === beta.userid);
  check("no canary traffic in either inbox", ![alpha, beta].some((a) => read(a.f("inbox.jsonl")).includes("MESH-CANARY")));

  // files
  const voice = join(ROOT, "memo.m4a"); writeFileSync(voice, `voice ${RUN}`);
  const doc = join(ROOT, "report.txt"); writeFileSync(doc, `transfer ${RUN}`.repeat(200));
  put(alpha, { type: "inline-file", to: beta.userid, path: voice, name: "../memo.m4a" });
  put(alpha, { type: "file", to: beta.userid, path: doc });
  put(alpha, { type: "file", to: beta.userid, path: join(ROOT, "missing.bin") });
  const inl = await until("the inline file in beta's inbox", () => jsonl(beta.f("inbox.jsonl")).find((m) => m.file && m.text.includes("memo.m4a")), 120_000);
  check(`inline file saved (${inl.text.replace(ROOT, "<scratch>")})`, read(inl.file) === `voice ${RUN}` && inl.file.startsWith(beta.f("downloads") + "/") && inl.from === alpha.userid);
  const tr = await until("the transferred file in beta's inbox", () => jsonl(beta.f("inbox.jsonl")).find((m) => m.file && m.text.includes("report.txt")), 180_000);
  check("file transfer saved", read(tr.file) === `transfer ${RUN}`.repeat(200));
  await until("alpha's dead letter for the missing file", () => jsonl(alpha.f("deadletter.jsonl")).find((d) => /file not found/.test(d.error)), 30_000);
  check("missing file -> deadletter.jsonl", true);

  // a picture relayed as text, the way a Beagle group does (small enough for one part)
  const pic = Buffer.alloc(300, RUN.length); pic.write(RUN);
  put(alpha, { type: "send", to: beta.userid, text: `Alpha ${RUN}: ${JSON.stringify({ fileName: "Screenshot_x.jpg", fileExtension: ".jpg", data: pic.toString("base64"), type: "image" })}` });
  const gp = await until("the relayed picture in beta's inbox", () => jsonl(beta.f("inbox.jsonl")).find((m) => m.text.startsWith(`Alpha ${RUN}: `)), 120_000);
  check(`picture in a text saved (${gp.text.replace(ROOT, "<scratch>")})`,
    gp.file && readFileSync(gp.file).equals(pic) && /^Alpha \S+: \[image\] Screenshot_x\.jpg \(300 bytes\) saved to /.test(gp.text) && !gp.text.includes(pic.toString("base64").slice(0, 40)));

  // diag
  put(alpha, { type: "diag", to: beta.userid });
  const diag = await until("alpha's diag.json", () => { try { return JSON.parse(read(alpha.f("diag.json"))); } catch { return null; } }, 30_000);
  check("diag.json names beta", diag.friends?.[beta.userid]?.friend?.pubkey === beta.userid);
}

let failed = false;
try { await main(); } catch (e) { failed = true; say(`ERROR ${e.message}`); }
finally {
  try { say(mesh("host", "stop").split("\n")[0]); } catch (e) { say(`host stop: ${e.message}`); }
}
const bad = checks.filter(([, ok]) => !ok);
say(`${checks.length - bad.length}/${checks.length} checks passed${failed ? " (stopped on an error)" : ""}`);
process.exit(bad.length || failed ? 1 : 0);
