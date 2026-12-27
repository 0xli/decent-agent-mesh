// names.mjs: the beagles.eth name gateway. ens.beagle.chat first (it opens everywhere, the workers.dev
// address does not open in mainland China); the old address only when the new one gives no answer
// (network error or a 5xx), never when it answered that a name does not exist (feedback#293).
// MESH_NAMES_URL replaces both. The request itself is unchanged: GET <gateway>/get/<name>.
export const NAMES_URLS = process.env.MESH_NAMES_URL
  ? [process.env.MESH_NAMES_URL.replace(/\/$/, "")]
  : ["https://ens.beagle.chat", "https://ens-gateway.beaglechat.workers.dev"];

/** The gateway's record for a full name (report.beagles.eth), or null when it has none. Throws when no gateway answers. */
export async function lookupName(name, fetchImpl = fetch, urls = NAMES_URLS, timeoutMs = 10_000) {
  let last;
  for (const base of urls) {
    try {
      const r = await fetchImpl(`${base}/get/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (r.status >= 500) { last = new Error(`${new URL(base).host} answered ${r.status}`); continue; }
      return r.ok ? await r.json() : null;
    } catch (e) { last = e; }
  }
  throw last ?? new Error("no name gateway");
}
