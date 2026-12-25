// The beagles.eth name service at two addresses (decent-hq feedback#293).
//
// ens.beagle.chat and ens-gateway.beaglechat.workers.dev are the same worker with the same data,
// but *.workers.dev cannot be reached on some networks. The rule every Beagle client follows
// (Android NameGateway.java, wallet nameService.js, beagle-web, beagle-ui, lan):
//   - reads: ens.beagle.chat first (10 s); the old address only on no answer, a 5xx or a 429
//     (15 s). Any other status, 400 and 404 too, is an answer. After the old address answered in
//     place of the new one it goes first for 10 minutes;
//   - writes: once, at the address that is first, never repeated at the other one;
//   - "unreachable" (NameServiceUnreachable) is not "not registered" (404).
// A host named by the caller (MESH_NAMES_URL) wins, with no fallback.

export const NAME_HOST = "https://ens.beagle.chat";
export const NAME_HOST_OLD = "https://ens-gateway.beaglechat.workers.dev";
export const NAME_READ_MS = 10_000;
export const NAME_READ_OLD_MS = 15_000;
export const OLD_FIRST_MS = 10 * 60_000;

export class NameServiceUnreachable extends Error {
  constructor(detail) {
    super(`the beagles.eth name service is unreachable (${detail})`);
    this.name = "NameServiceUnreachable";
  }
}

const retryable = (status) => status >= 500 || status === 429;

/** { read(path), write(path, init), order() }. read throws NameServiceUnreachable. */
export function createNameService({ fetchImpl = fetch, hosts = null, now = () => Date.now() } = {}) {
  const fixed = Array.isArray(hosts) && hosts.length ? hosts.map((h) => String(h).replace(/\/+$/, "")) : null;
  let oldFirstUntil = 0;
  const order = () => fixed || (now() < oldFirstUntil ? [NAME_HOST_OLD, NAME_HOST] : [NAME_HOST, NAME_HOST_OLD]);
  const ask = (host, path, init) =>
    fetchImpl(host + path, { ...init, signal: AbortSignal.timeout(host === NAME_HOST ? NAME_READ_MS : NAME_READ_OLD_MS) });

  async function read(path) {
    const list = order();
    let last = "";
    for (const host of list) {
      let r;
      try { r = await ask(host, path, { method: "GET" }); }
      catch (e) { last = `${host}: ${e?.name === "TimeoutError" || e?.name === "AbortError" ? "no answer" : e?.message || e}`; continue; }
      if (retryable(r.status)) { last = `${host}: HTTP ${r.status}`; continue; }
      if (!fixed) {
        if (host === NAME_HOST_OLD && list[0] === NAME_HOST) oldFirstUntil = now() + OLD_FIRST_MS;
        if (host === NAME_HOST && list[0] === NAME_HOST_OLD) oldFirstUntil = 0;
      }
      return r;
    }
    throw new NameServiceUnreachable(last);
  }

  const write = (path, init) => ask(order()[0], path, init);
  return { read, write, order };
}
