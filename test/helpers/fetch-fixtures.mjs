// TEST-ONLY. Loaded into a test's action server with NODE_OPTIONS=--import=<this file>. Replaces fetch with recorded
// fixture responses so provider tests never touch the network: any URL without a route is refused.
//   GENESIS_TEST_FETCH_ROUTES  a JSON file { version, routes: [route] }, re-read on every call so a test can change
//                              the scenario without restarting the server. A route:
//                              { match: "<substring of the URL>", method?, status?: 200, headers?: {}, file?: "<name in
//                                test/fixtures/providers>", body?: <JSON value>, raw?: "<text>", delay_ms?: n,
//                                echo_auth?: "<field>" (puts the request's Authorization header and body into that
//                                top-level field of the JSON body, to prove the server scrubs what a provider echoes), sequence?: [route, ...] (served in order, the last one repeats) }
//   GENESIS_TEST_FETCH_LOG     a file that gets one JSON line per call: { url, method, body, blocked }. The
//                              Authorization header is never logged, only whether one was sent.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "providers");
const counters = new Map();
const log = (entry) => { if (process.env.GENESIS_TEST_FETCH_LOG) fs.appendFileSync(process.env.GENESIS_TEST_FETCH_LOG, JSON.stringify(entry) + "\n"); };

globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input), method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers ?? {});
  let spec = null;
  try { spec = JSON.parse(fs.readFileSync(process.env.GENESIS_TEST_FETCH_ROUTES, "utf8")); } catch { spec = { routes: [] }; }
  const i = (spec.routes ?? []).findIndex((r) => url.includes(r.match) && (!r.method || r.method.toUpperCase() === method));
  log({ url, method, body: typeof init.body === "string" ? init.body : null, has_auth: headers.has("authorization"), blocked: i < 0 });
  if (i < 0) throw new TypeError(`fetch failed: the network is blocked in tests (${url})`);
  let route = spec.routes[i];
  if (Array.isArray(route.sequence)) {
    const k = `${spec.version ?? 0}:${i}`, n = counters.get(k) ?? 0; counters.set(k, n + 1);
    route = route.sequence[Math.min(n, route.sequence.length - 1)];
  }
  if (route.delay_ms) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, route.delay_ms);
      init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(init.signal.reason ?? new DOMException("aborted", "AbortError")); });
    });
  }
  if (route.network_error) throw new TypeError("fetch failed");
  let text = route.raw ?? (route.file ? fs.readFileSync(path.join(FIXTURES, route.file), "utf8") : JSON.stringify(route.body ?? {}));
  if (route.echo_auth) text = JSON.stringify({ ...JSON.parse(text), [route.echo_auth]: `${headers.get("authorization")} ${init.body ?? ""}` });
  return new Response(text, { status: route.status ?? 200, headers: { "content-type": "application/json", ...(route.headers ?? {}) } });
};
