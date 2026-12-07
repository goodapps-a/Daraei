// Shared runtime-independent JSON HTTP fetcher factory (resolves globalThis.fetch dynamically)

export function createFetchJson({
  fetchImpl = null,
  defaultHeaders = { accept: 'application/json', 'user-agent': 'Darayi/1.0 (personal portfolio app)' },
  defaultTimeoutSec = 7,
  buildInit = null
} = {}) {
  return async function fetchJSON(url, seconds = defaultTimeoutSec, extraOpts = undefined) {
    const init = {
      headers: { ...defaultHeaders },
      signal: AbortSignal.timeout(seconds * 1000)
    };
    if (typeof buildInit === 'function') {
      buildInit(init, extraOpts);
    }
    const fn = fetchImpl || globalThis.fetch;
    const res = await fn(url, init);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  };
}
