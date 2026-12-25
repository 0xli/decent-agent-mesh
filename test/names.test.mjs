// beagles.eth at two addresses (names.mjs, feedback#293) and mcp's resolveBeaglesName on top of it.
import test from "node:test";
import assert from "node:assert/strict";
import { createNameService, NameServiceUnreachable, NAME_HOST, NAME_HOST_OLD, OLD_FIRST_MS } from "../names.mjs";
import { resolveBeaglesName } from "../mcp.mjs";

function fake(plan, body = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const host = new URL(url).origin;
    calls.push(`${init.method || "GET"} ${host}`);
    const v = plan[host];
    if (v instanceof Error) throw v;
    return new Response(JSON.stringify(body), { status: v });
  };
  return { fetchImpl, calls };
}

test("reads: ens.beagle.chat first; 200, 400 and 404 are answers", async () => {
  for (const st of [200, 400, 404]) {
    const k = fake({ [NAME_HOST]: st, [NAME_HOST_OLD]: 200 });
    assert.equal((await createNameService({ fetchImpl: k.fetchImpl }).read("/names")).status, st);
    assert.deepEqual(k.calls, [`GET ${NAME_HOST}`]);
  }
});

test("reads: no answer, 5xx or 429 → the old address, first for 10 minutes after", async () => {
  for (const bad of [new TypeError("fetch failed"), 500, 429]) {
    let t = 0;
    const k = fake({ [NAME_HOST]: bad, [NAME_HOST_OLD]: 200 });
    const ns = createNameService({ fetchImpl: k.fetchImpl, now: () => t });
    assert.equal((await ns.read("/names")).status, 200);
    assert.deepEqual(k.calls, [`GET ${NAME_HOST}`, `GET ${NAME_HOST_OLD}`]);
    assert.deepEqual(ns.order(), [NAME_HOST_OLD, NAME_HOST]);
    t = OLD_FIRST_MS + 1;
    assert.equal(ns.order()[0], NAME_HOST);
  }
});

test("reads: neither answers → NameServiceUnreachable; a named host wins with no fallback", async () => {
  const k = fake({ [NAME_HOST]: 503, [NAME_HOST_OLD]: new TypeError("fetch failed") });
  await assert.rejects(createNameService({ fetchImpl: k.fetchImpl }).read("/names"), NameServiceUnreachable);
  const k2 = fake({ "https://gw.example": 503, [NAME_HOST]: 200 });
  await assert.rejects(createNameService({ fetchImpl: k2.fetchImpl, hosts: ["https://gw.example"] }).read("/names"), NameServiceUnreachable);
  assert.deepEqual(k2.calls, ["GET https://gw.example"]);
});

test("writes go once and are never repeated", async () => {
  const k = fake({ [NAME_HOST]: new TypeError("fetch failed"), [NAME_HOST_OLD]: 200 });
  await assert.rejects(createNameService({ fetchImpl: k.fetchImpl }).write("/set", { method: "POST" }));
  assert.deepEqual(k.calls, [`POST ${NAME_HOST}`]);
});

test("resolveBeaglesName: found via the fallback; 404 = not registered; unreachable is said as such", async () => {
  const rec = { texts: { carrierAddress: "ADDR" } };
  let k = fake({ [NAME_HOST]: new TypeError("fetch failed"), [NAME_HOST_OLD]: 200 }, rec);
  assert.deepEqual(await resolveBeaglesName("report", k.fetchImpl), { address: "ADDR", name: "report.beagles.eth" });
  k = fake({ [NAME_HOST]: 404, [NAME_HOST_OLD]: 200 }, rec);
  assert.deepEqual(await resolveBeaglesName("nobody", k.fetchImpl), { error: "nobody.beagles.eth is not registered" });
  k = fake({ [NAME_HOST]: 503, [NAME_HOST_OLD]: 502 });
  const r = await resolveBeaglesName("report", k.fetchImpl);
  assert.match(r.error, /could not look up report\.beagles\.eth: the beagles\.eth name service is unreachable/);
});
