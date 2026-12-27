// names.mjs: ens.beagle.chat first; the old gateway only when the new one gives no answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupName, NAMES_URLS } from "../names.mjs";

const rec = { name: "report.beagles.eth", texts: { carrierAddress: "A".repeat(52) } };
const fake = (behave, calls) => async (u) => {
  calls.push(new URL(u).host);
  const r = behave(new URL(u).host);
  if (r instanceof Error) throw r;
  return new Response(r === 200 ? JSON.stringify(rec) : "{}", { status: r });
};

test("names: new gateway first, the old one only on no answer, never after a 'no such name'", async () => {
  if (!process.env.MESH_NAMES_URL) assert.deepEqual(NAMES_URLS, ["https://ens.beagle.chat", "https://ens-gateway.beaglechat.workers.dev"]);
  const urls = ["https://ens.beagle.chat", "https://ens-gateway.beaglechat.workers.dev"];
  let calls = [];
  assert.deepEqual(await lookupName("report.beagles.eth", fake(() => 200, calls), urls), rec);
  assert.deepEqual(calls, ["ens.beagle.chat"]);
  calls = [];
  assert.equal(await lookupName("nobody.beagles.eth", fake(() => 404, calls), urls), null);
  assert.deepEqual(calls, ["ens.beagle.chat"], "a 404 is an answer");
  calls = [];
  assert.deepEqual(await lookupName("report.beagles.eth", fake((h) => (h === "ens.beagle.chat" ? new TypeError("fetch failed") : 200), calls), urls), rec);
  assert.deepEqual(calls, ["ens.beagle.chat", "ens-gateway.beaglechat.workers.dev"]);
  calls = [];
  assert.deepEqual(await lookupName("report.beagles.eth", fake((h) => (h === "ens.beagle.chat" ? 503 : 200), calls), urls), rec);
  await assert.rejects(lookupName("report.beagles.eth", fake(() => new TypeError("fetch failed"), []), urls), /fetch failed/);
});
