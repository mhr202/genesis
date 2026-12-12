// Shared HTTP for data providers: one timeout, at most one retry, pacing per provider, and errors that name the
// provider. Node's built-in fetch only. Providers pass `fetch` through so unit tests can hand in a fixture.
export const USER_AGENT = "genesis-research (+https://github.com/mhr202/genesis)";

export class ProviderError extends Error {
  // kind: timeout | network | rate_limited | server | refused | malformed | auth | funds
  // chargeUnknown: a paid request may have been charged even though no answer came back.
  constructor(provider, message, { kind = "refused", waitS = null, chargeUnknown = false, costUsd = null } = {}) {
    super(`${provider}: ${message}`);
    this.provider = provider; this.kind = kind; this.waitS = waitS; this.chargeUnknown = chargeUnknown; this.costUsd = costUsd;
  }
}

// Test and operator knobs. GENESIS_PROVIDER_TIMEOUT_MS overrides every timeout; GENESIS_PROVIDER_PACE scales every
// wait (pacing and back-off), so 0 makes tests instant. Neither can raise a limit above the provider's own.
const envNum = (k) => { const v = Number(process.env[k]); return Number.isFinite(v) && v >= 0 ? v : null; };
export const timeoutMs = (dflt) => envNum("GENESIS_PROVIDER_TIMEOUT_MS") ?? dflt;
const pace = () => envNum("GENESIS_PROVIDER_PACE") ?? 1;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace()));

// The longest Genesis waits for a provider's back-off before giving up on this lookup.
export const MAX_WAIT_S = 15;

// Keeps calls to one provider at least minIntervalMs apart within this server process.
const nextSlot = new Map();
export async function paced(provider, minIntervalMs) {
  const now = Date.now(), at = Math.max(now, nextSlot.get(provider) ?? 0);
  if ((at - now) / 1000 > MAX_WAIT_S) throw new ProviderError(provider, `too many lookups in a short time; try again in ${Math.ceil((at - now) / 1000)} seconds`, { kind: "rate_limited" });
  nextSlot.set(provider, at + minIntervalMs * pace());
  if (at > now) await sleep(at - now);
}
// A provider asked Genesis to wait (Stack Exchange's backoff, a reset header): hold the next call until then.
export function holdUntil(provider, epochMs) { if (epochMs > (nextSlot.get(provider) ?? 0)) nextSlot.set(provider, epochMs); }
export function resetPacing() { nextSlot.clear(); }

const waitFromHeaders = (h) => {
  const ra = Number(h.get("retry-after"));
  if (Number.isFinite(ra) && ra >= 0) return ra;
  const reset = Number(h.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, Math.ceil(reset - Date.now() / 1000));
  return null;
};

// One HTTP request with a timeout. `check(json, res)` lets a provider turn an HTTP-200 refusal (an error code in
// the body) into a ProviderError. Retries once, and only when waiting is short and safe:
//   rate limited (429, a 403 with no quota left, or a provider refusal code), a 5xx, or a network error before
//   any answer. A paid request is never retried after a timeout or a dropped connection, because the charge is
//   unknown; it is retried after an explicit rate-limit refusal, which is not charged.
export async function requestJson(provider, url, { method = "GET", headers = {}, body, timeout = 10_000, fetch: f = globalThis.fetch, paid = false, check = null } = {}) {
  const once = async () => {
    let res;
    try {
      res = await f(url, { method, headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...headers }, body, redirect: "follow", signal: AbortSignal.timeout(timeoutMs(timeout)) });
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new ProviderError(provider, `timed out after ${Math.round(timeoutMs(timeout) / 100) / 10}s`, { kind: "timeout", chargeUnknown: paid });
      throw new ProviderError(provider, "could not be reached (network error)", { kind: "network", chargeUnknown: paid });
    }
    if (res.status === 401) throw new ProviderError(provider, "refused the credentials (HTTP 401)", { kind: "auth" });
    if (res.status === 402) throw new ProviderError(provider, "says payment is required (HTTP 402): the account needs funds", { kind: "funds" });
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (res.status === 429 || (res.status === 403 && (remaining === "0" || res.headers.get("retry-after")))) {
      throw new ProviderError(provider, `refused: rate limit reached (HTTP ${res.status})`, { kind: "rate_limited", waitS: waitFromHeaders(res.headers) ?? 5 });
    }
    if (res.status >= 500) throw new ProviderError(provider, `had a server error (HTTP ${res.status})`, { kind: "server", waitS: waitFromHeaders(res.headers) ?? 2 });
    let text;
    try { text = await res.text(); } catch { throw new ProviderError(provider, "dropped the connection while answering", { kind: "network", chargeUnknown: paid }); }
    let json;
    try { json = JSON.parse(text); } catch { throw new ProviderError(provider, `returned a response Genesis could not read (HTTP ${res.status}, not JSON)`, { kind: "malformed" }); }
    if (check) { const refusal = check(json, res); if (refusal) throw refusal; }
    if (res.status >= 400) throw new ProviderError(provider, `refused the request (HTTP ${res.status})`, { kind: "refused" });
    return json;
  };
  try { return await once(); }
  catch (e) {
    if (!(e instanceof ProviderError)) throw new ProviderError(provider, `failed: ${String(e?.message ?? e).slice(0, 120)}`, { kind: "refused" });
    const retryable = e.kind === "rate_limited" || e.kind === "server" || (e.kind === "network" && !paid);
    if (!retryable) throw e;
    const wait = e.waitS ?? 1;
    if (wait > MAX_WAIT_S) throw new ProviderError(provider, `${e.message.replace(`${provider}: `, "")}; it asks Genesis to wait ${wait} seconds, so this lookup was skipped`, { kind: e.kind });
    await sleep(wait * 1000);
    return once();
  }
}
