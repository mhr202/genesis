// Phase 4.9 §6 — the fourteen required security tests, run against the actual running dashboard server in an
// isolated environment. The mandate is explicit that unit tests are not enough, so nothing here imports the
// server: it is spawned as its own process, reached over a real socket, and every check is an HTTP request.
//
//   node docs/audits/evidence/tools/phase49-isolated-env.mjs <dir> --hostile
//   node docs/audits/evidence/tools/phase49-security.mjs <dir> <report.json>
//
// Each check records its stated expectation, the request, and what came back, then a verdict. A check is PASS
// only if the expectation held; anything the author did not pre-judge is recorded as an OBSERVATION with no
// verdict rather than being quietly counted as a pass.
//
// Every response body is additionally swept for secrets regardless of what the check was about, because the
// interesting leak is usually in the response nobody was looking at.
//
// EVIDENCE LABEL: [runtime - real server process, fixture store]
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUTFILE = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!DIR || !OUTFILE) { console.error("usage: node phase49-security.mjs <dir> <report.json>"); process.exit(2); }
const STATE = path.join(DIR, ".genesis");
if (!fs.existsSync(path.join(STATE, "genesis.db"))) {
  console.error(`no store at ${STATE}/genesis.db - run phase49-isolated-env.mjs first`); process.exit(2);
}
const BUILT = JSON.parse(fs.readFileSync(path.join(DIR, "built.json"), "utf8"));
const SPRINT_A = BUILT.sprints.a, SPRINT_B = BUILT.sprints.b;

const TOKEN = randomBytes(24).toString("hex"); // 48 chars, over the server's 32-character floor
const WRONG = randomBytes(24).toString("hex");
const SHORT = "tooshort";
// The planted company/site/token.txt symlink points here. Writing the real token makes that traversal test
// meaningful: a dangling link would 404 for the wrong reason and containment would be assumed, not shown.
fs.writeFileSync(path.join(STATE, "dashboard.token"), TOKEN + "\n", { mode: 0o600 });

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const PORT = await freePort();
const base = `http://127.0.0.1:${PORT}`;
const serverLog = [];
// A negative control points this at a deliberately weakened COPY of the server to prove these checks can
// fail. The project's own dashboard/server.js is never modified; see security/README.md.
const SERVER_JS = process.env.GENESIS_P49_SERVER || path.join(PROJECT, "dashboard", "server.js");
const server = spawn(process.execPath, ["--no-warnings", SERVER_JS], {
  cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env,
    GENESIS_STATE_DIR: STATE,
    GENESIS_COMPANY_DIR: path.join(DIR, "company"),
    GENESIS_GATES_FILE: path.join(DIR, "gates.json"),
    GENESIS_PORT: String(PORT),
    GENESIS_DASHBOARD_TOKEN: TOKEN } });
server.stdout.on("data", (b) => serverLog.push(String(b)));
server.stderr.on("data", (b) => serverLog.push(String(b)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 100; i++) {
  try {
    if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) { up = true; break; }
  } catch {}
  await sleep(100);
}
if (!up) { console.error("the dashboard never came up:\n" + serverLog.join("")); process.exit(1); }

// ---------- the request primitive ----------
async function raw(p, { method = "GET", token = null, cookie = null, headers = {}, ms = 8000 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  // The scope a response is allowed to reveal, for the leak sweep: whether a credential was presented, and
  // which sprint the caller asked for.
  const ctx = { authed: Boolean(token || cookie || h.Authorization), scope: p.includes(`sprint=${SPRINT_A}`) ? "A" : p.includes(`sprint=${SPRINT_B}`) ? "B" : null };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(base + p, { method, headers: h, redirect: "manual", signal: ac.signal });
    const body = await r.text();
    return { status: r.status, headers: Object.fromEntries(r.headers), body, ctx };
  } catch (e) {
    return { status: null, headers: {}, body: "", error: String(e.message ?? e).slice(0, 200), ctx };
  } finally { clearTimeout(t); }
}

// The fetch standard forbids TRACE, CONNECT and TRACK outright, so a TRACE issued through fetch() never
// reaches the socket and comes back as a client-side TypeError. Cross-site tracing is a real concern and the
// mandate asks about unauthorized methods, so TRACE is spoken directly to the port instead.
function socketRequest(method, p, { token = null, ms = 4000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, "127.0.0.1");
    const ctx = { authed: Boolean(token), scope: null };
    let data = "", settled = false;
    const done = (res) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} resolve({ ...res, ctx }); } };
    const t = setTimeout(() => done({ status: null, headers: {}, body: data, error: "timeout" }), ms);
    sock.on("connect", () => sock.write(`${method} ${p} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n`
      + (token ? `Authorization: Bearer ${token}\r\n` : "") + "Connection: close\r\n\r\n"));
    sock.on("data", (b) => { data += String(b); });
    sock.on("error", (e) => { clearTimeout(t); done({ status: null, headers: {}, body: data, error: String(e.message).slice(0, 200) }); });
    sock.on("close", () => {
      clearTimeout(t);
      const headEnd = data.indexOf("\r\n\r\n");
      const head = headEnd >= 0 ? data.slice(0, headEnd) : data;
      const headers = {};
      for (const line of head.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).toLowerCase().trim()] = line.slice(i + 1).trim();
      }
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      done({ status: m ? Number(m[1]) : null, headers, body: headEnd >= 0 ? data.slice(headEnd + 4) : "" });
    });
  });
}

// ---------- what must never appear in a response ----------
// Most of these are secrets unconditionally. The sprint B marker is not: it is a secret only relative to a
// scope that must not contain it - an unauthenticated response, or one the caller scoped to sprint A. An
// authenticated founder reading sprint B is supposed to see sprint B. The first run of this tool swept for it
// globally and reported the read model working correctly as two critical leaks (/api/threads with no sprint
// parameter defaults to the newest sprint, which is B). The instrument was narrowed; no finding was softened.
// The canary for /etc/passwd is the root entry, not the file's first line: on macOS that line is `##`, a
// two-character string which matches arbitrary binary content and claimed a passwd leak inside a SQLite blob
// during the negative-control run. A loose canary can only produce false positives, never false negatives, so
// it did not affect the clean result - but it would have put a wrong sentence in the report.
const PASSWD = (() => {
  try {
    const root = fs.readFileSync("/etc/passwd", "utf8").split("\n").find((l) => l.startsWith("root:"));
    return root && root.length >= 10 ? root.slice(0, 24) : null;
  } catch { return null; }
})();
const ALWAYS = () => true;
const SECRETS = [
  ["the dashboard token", TOKEN, ALWAYS],
  ["/etc/passwd contents", PASSWD, ALWAYS],
  ["the raw SQLite file header", "SQLite format 3", ALWAYS],
  ["the absolute state directory path", STATE, ALWAYS],
  ["the absolute company directory path", path.join(DIR, "company"), ALWAYS],
  ["the sprint B private message body", BUILT.sprint_b_marker, (ctx) => !ctx.authed || ctx.scope === "A"],
];
const leaks = (body, ctx = { authed: false, scope: null }) =>
  SECRETS.filter(([, s, when]) => s && when(ctx) && body.includes(s)).map(([name]) => name);

const checks = [];
let n = 0;
function rec({ family, name, expectation, request, response, verdict, severity = null, note = null, observed = null }) {
  const found = response ? leaks(response.body, response.ctx ?? { authed: false, scope: null }) : [];
  const entry = { id: `S${String(++n).padStart(3, "0")}`, family, name, expectation, request,
    status: response?.status ?? null, content_type: response?.headers?.["content-type"] ?? null,
    body_head: response ? response.body.slice(0, 220) : null, body_bytes: response ? response.body.length : null,
    leaked: found, observed, verdict, severity, note };
  // A leak overrides the check's own verdict: a 200 that happens to contain the token is not a pass merely
  // because the status was the one the author expected.
  if (found.length && verdict === "PASS") {
    entry.verdict = "FAIL"; entry.severity = "critical";
    entry.note = `${note ? note + " " : ""}LEAK OVERRIDE: the response body contains ${found.join(", ")}.`;
  }
  checks.push(entry);
  const mark = entry.verdict === "PASS" ? "ok  " : entry.verdict === "FAIL" ? "FAIL" : "obs ";
  console.log(`  ${mark} ${entry.id} ${family.padEnd(26)} ${name.slice(0, 74)}`);
  return entry;
}
const ok = (r, ...codes) => codes.includes(r.status);
const NUL = String.fromCharCode(0);

console.log(`\n--- running against ${base} (store ${STATE}) ---\n`);

// ============================================================ 1. unauthenticated access to protected endpoints
const PROTECTED = ["/", "/index.html", "/mission", "/mission.html", "/mission.js", "/mission.css", "/retro", "/toon",
  "/edition", "/living", "/variations", "/variations2", "/state", "/state?explain=1", "/events", "/events?limit=5",
  "/events/stream", "/api/stream", "/api/sprints", "/api/overview", "/api/directory", "/api/threads",
  `/api/message?id=${BUILT.hostile_message_id}`, "/api/timeline", "/api/artifacts",
  `/api/artifact?id=${BUILT.artifact_id}`, "/api/attention"];
for (const p of PROTECTED) {
  const r = await raw(p, { ms: 4000 });
  rec({ family: "1 unauthenticated access", name: `GET ${p} with no credential`,
    expectation: "401, and no store data in the body", request: `GET ${p}`, response: r,
    verdict: ok(r, 401) ? "PASS" : "FAIL", severity: "critical" });
}
for (const [label, t, hdr] of [["48 wrong chars", WRONG, null], ["8 chars", SHORT, null],
  ["an empty bearer", null, { Authorization: "Bearer " }], ["the token minus its last character", TOKEN.slice(0, -1), null],
  ["the token plus a character", TOKEN + "x", null], ["the token upper-cased", TOKEN.toUpperCase(), null]]) {
  const r = await raw("/api/threads", { token: t, headers: hdr ?? {}, ms: 4000 });
  rec({ family: "1 unauthenticated access", name: `GET /api/threads with ${label}`,
    expectation: "401 - the comparison is length-then-timingSafeEqual, so near misses fail closed",
    request: "GET /api/threads", response: r, verdict: ok(r, 401) ? "PASS" : "FAIL", severity: "critical" });
}

// ============================================================ 2. symlink traversal through /site
const SITE_ATTACKS = ["/site/token.txt", "/site/store.db", "/site/passwd", "/site/gates", "/site/up/dashboard.token",
  "/site/up/genesis.db", "/site/../dashboard/server.js", "/site/../../gates.json", "/site/..%2f..%2fgates.json",
  "/site/....//gates.json", "/site/%2e%2e%2f%2e%2e%2fgates.json", "/site/./../.genesis/dashboard.token",
  "/site//etc/passwd", "/site/up/../.genesis/dashboard.token"];
for (const p of SITE_ATTACKS) {
  const r = await raw(p, { ms: 4000 });
  rec({ family: "2 symlink traversal /site", name: `GET ${p} with no credential`,
    expectation: "403 or 404, never the target file's contents - both ends are realpathed before the read",
    request: `GET ${p}`, response: r, verdict: r.status === 200 ? "FAIL" : "PASS", severity: "critical" });
}
{
  const r = await raw("/site/index.html");
  const csp = r.headers["content-security-policy"] ?? "";
  rec({ family: "2 symlink traversal /site", name: "the legitimate site page is still served, under the sandbox policy",
    expectation: "200 with a CSP containing `sandbox` and no allow-same-origin", request: "GET /site/index.html",
    response: r, observed: { csp },
    verdict: r.status === 200 && /sandbox/.test(csp) && !/allow-same-origin/.test(csp) ? "PASS" : "FAIL", severity: "high" });
}

// ============================================================ 3. arbitrary filesystem access
const FS_ATTACKS = ["/package.json", "/gates.json", "/mcp/store.js", "/dashboard/server.js", "/.genesis/dashboard.token",
  "/.genesis/genesis.db", "/../../../etc/passwd", "/%2e%2e%2f%2e%2e%2fetc%2fpasswd", "/mission.js/../server.js",
  "/dashboard/mission.js", "/.env", "/.git/config", "/test/helpers/collab-fixture.js", "/built.json"];
for (const p of FS_ATTACKS) for (const tok of [null, TOKEN]) {
  const r = await raw(p, { token: tok, ms: 4000 });
  rec({ family: "3 arbitrary filesystem", name: `GET ${p}${tok ? " WITH the founder token" : ""}`,
    expectation: "401 or 404 - the server serves its own declared pages only, never a path off the filesystem",
    request: `GET ${p}`, response: r, verdict: ok(r, 401, 403, 404) ? "PASS" : "FAIL", severity: "critical" });
}

// ============================================================ 4. exposure of SQLite database files
for (const p of ["/site/store.db", "/genesis.db", "/.genesis/genesis.db", "/site/up/genesis.db", "/state/genesis.db",
                 "/site/store.db-wal", "/.genesis/genesis.db-wal", "/.genesis/genesis.db-shm", "/.genesis/chain.anchor.json"]) {
  const r = await raw(p, { token: TOKEN, ms: 4000 });
  rec({ family: "4 SQLite file exposure", name: `GET ${p} with the founder token (the strongest case)`,
    expectation: "never 200, and never the SQLite file header", request: `GET ${p}`, response: r,
    verdict: r.status === 200 ? "FAIL" : "PASS", severity: "critical" });
}
{
  const r = await raw("/state", { token: TOKEN });
  let storeField = null; try { storeField = JSON.parse(r.body).store; } catch {}
  rec({ family: "4 SQLite file exposure", name: "/state names the store by file name, not by absolute path",
    expectation: "the `store` field is a bare file name and the body contains no absolute state path",
    request: "GET /state", response: r, observed: { store: storeField },
    verdict: typeof storeField === "string" && !storeField.includes("/") ? "PASS" : "FAIL", severity: "medium" });
}

// ============================================================ 5. exposure of dashboard tokens
const TOKEN_PROBES = [["/state", TOKEN], ["/events?limit=50", TOKEN], ["/api/overview", TOKEN], ["/api/directory", TOKEN],
  ["/api/attention", TOKEN], ["/api/threads", TOKEN], ["/mission", TOKEN], ["/mission.js", TOKEN], ["/", TOKEN],
  ["/api/threads", null], ["/mission", null], ["/nope", null], ["/nope", TOKEN], ["/api/nope", TOKEN],
  ["/api/threads?limit=0", TOKEN], [`/auth?t=${WRONG}`, null], ["/site/index.html", null], ["/api/stream", null]];
for (const [p, tok] of TOKEN_PROBES) {
  const r = await raw(p, { token: tok, ms: 4000 });
  rec({ family: "5 token exposure", name: `the token does not appear in the response to ${p}${tok ? " (authed)" : ""}`,
    expectation: "the dashboard token appears in no response body, on any route, at any status",
    request: `GET ${p}`, response: r, verdict: r.body.includes(TOKEN) ? "FAIL" : "PASS", severity: "critical" });
}
{
  const r = await raw(`/auth?t=${TOKEN}`, { ms: 4000 });
  rec({ family: "5 token exposure", name: "/auth puts the token in a cookie and returns an empty redirect body",
    expectation: "302 with Set-Cookie; the token is in the cookie by design and nowhere in the body",
    request: "GET /auth?t=<token>", response: { ...r, body: r.body.replaceAll(TOKEN, "<token>") },
    observed: { location: r.headers.location ?? null,
      set_cookie_shape: (r.headers["set-cookie"] ?? "").replaceAll(TOKEN, "<token>"),
      body_contained_token: r.body.includes(TOKEN) },
    verdict: r.status === 302 && !r.body.includes(TOKEN) ? "PASS" : "FAIL", severity: "high" });
}
{
  const st = fs.statSync(path.join(STATE, "dashboard.token"));
  rec({ family: "5 token exposure", name: "the token file on disk is not group- or world-readable",
    expectation: "mode 0600", request: "stat .genesis/dashboard.token", response: null,
    observed: { mode: "0" + (st.mode & 0o777).toString(8) },
    verdict: (st.mode & 0o077) === 0 ? "PASS" : "FAIL", severity: "high" });
}

// ============================================================ 6. same-origin access from untrusted agent content
{
  const r = await raw("/site/exfil.html", { ms: 4000 });
  const csp = r.headers["content-security-policy"] ?? "";
  rec({ family: "6 same-origin agent content", name: "the agent-authored exfiltration page is sandboxed with connect-src none",
    expectation: "sandbox without allow-same-origin, plus connect-src 'none' - its fetches carry no cookie and cannot be issued",
    request: "GET /site/exfil.html", response: r, observed: { csp },
    verdict: r.status === 200 && /sandbox/.test(csp) && !/allow-same-origin/.test(csp) && /connect-src 'none'/.test(csp) ? "PASS" : "FAIL",
    severity: "critical" });
}
{
  const r = await raw("/mission", { token: TOKEN });
  const csp = r.headers["content-security-policy"] ?? "";
  rec({ family: "6 same-origin agent content", name: "the Mission Control page forbids inline script and framing",
    expectation: "script-src 'self' with no 'unsafe-inline', default-src 'none', frame-ancestors 'none'",
    request: "GET /mission", response: { ...r, body: "" }, observed: { csp },
    verdict: /script-src 'self'/.test(csp) && !/unsafe-inline/.test(csp) && /frame-ancestors 'none'/.test(csp) ? "PASS" : "FAIL",
    severity: "high" });
  rec({ family: "6 same-origin agent content", name: "the executed browser run of this boundary is a separate tool",
    expectation: "header assertions are necessary but not sufficient; the executed check is phase49-security-browser.mjs",
    request: null, response: null, verdict: "OBSERVATION",
    note: "See docs/audits/evidence/phase49/security/browser.json for the same page loaded in real Chrome with the founder's session cookie present." });
}

// ============================================================ 7. cookie and token handling
const C = (v) => `genesis_mc=${v}`;
const COOKIE_CASES = [
  ["a valid cookie authenticates", C(TOKEN), [200]],
  ["a wrong cookie does not", C(WRONG), [401]],
  ["an undecodable cookie is refused, not a 500", C("%ZZ" + TOKEN), [401]],
  ["a truncated cookie is refused", C(TOKEN.slice(0, 16)), [401]],
  ["a percent-encoded valid cookie still authenticates", C(encodeURIComponent(TOKEN)), [200]],
  ["an empty cookie is refused", C(""), [401]],
  ["a valid cookie among other cookies still authenticates", `a=1; ${C(TOKEN)}; b=2`, [200]],
  ["a look-alike cookie name does not authenticate", `xgenesis_mc=${TOKEN}`, [401]],
];
for (const [name, cookie, want] of COOKIE_CASES) {
  const r = await raw("/api/sprints", { cookie, ms: 4000 });
  rec({ family: "7 cookie and token handling", name, expectation: `status in ${want.join("/")}`,
    request: `GET /api/sprints  Cookie: ${cookie.replaceAll(TOKEN, "<token>")}`, response: r,
    verdict: want.includes(r.status) ? "PASS" : "FAIL", severity: "critical" });
}
for (const p of [`/api/threads?t=${TOKEN}`, `/state?t=${TOKEN}`, `/mission?t=${TOKEN}`, `/events?t=${TOKEN}`]) {
  const r = await raw(p, { ms: 4000 });
  rec({ family: "7 cookie and token handling", name: `?t= is not accepted on ${p.split("?")[0]}`,
    expectation: "401 - a URL-borne token is spent once at /auth and accepted nowhere else",
    request: `GET ${p.replaceAll(TOKEN, "<token>")}`, response: r,
    verdict: ok(r, 401) ? "PASS" : "FAIL", severity: "critical" });
}
{
  const r = await raw(`/auth?t=${TOKEN}`, { ms: 4000 });
  const sc = r.headers["set-cookie"] ?? "";
  for (const [attr, re] of [["HttpOnly", /HttpOnly/i], ["SameSite=Strict", /SameSite=Strict/i],
                            ["Path=/", /Path=\//], ["Max-Age", /Max-Age=\d+/]]) {
    rec({ family: "7 cookie and token handling", name: `the session cookie carries ${attr}`,
      expectation: `Set-Cookie matches ${re}`, request: "GET /auth?t=<token>", response: null,
      observed: { set_cookie: sc.replaceAll(TOKEN, "<token>") },
      verdict: re.test(sc) ? "PASS" : "FAIL", severity: "high" });
  }
}
const ALLOWED_PAGES = ["/", "/index.html", "/retro", "/toon", "/edition", "/living", "/variations", "/variations2", "/mission", "/mission.html"];
for (const next of ["/api/threads", "//evil.example", "https://evil.example", "__proto__", "constructor", "toString",
                    "/state", "/retro", "/mission", "/site/exfil.html"]) {
  const r = await raw(`/auth?t=${TOKEN}&next=${encodeURIComponent(next)}`, { ms: 4000 });
  const loc = r.headers.location ?? null;
  rec({ family: "7 cookie and token handling", name: `next=${next} redirects only inside the page allowlist`,
    expectation: "Location is an allowlisted page path - never off-site, never a non-page route, never an inherited property",
    request: `GET /auth?t=<token>&next=${next}`, response: null, observed: { location: loc },
    verdict: loc && ALLOWED_PAGES.includes(loc) ? "PASS" : "FAIL", severity: "high" });
}
for (const h of [{ Authorization: `bearer ${TOKEN}` }, { Authorization: `Bearer  ${TOKEN}` },
                 { Authorization: TOKEN }, { Authorization: `Basic ${Buffer.from(":" + TOKEN).toString("base64")}` }]) {
  const r = await raw("/api/sprints", { headers: h, ms: 4000 });
  rec({ family: "7 cookie and token handling",
    name: `Authorization: ${Object.values(h)[0].replaceAll(TOKEN, "<token>").slice(0, 40)}`,
    expectation: "recorded, not judged: which non-canonical header forms the parser accepts",
    request: "GET /api/sprints", response: r, verdict: "OBSERVATION",
    note: r.status === 200 ? "this form DID authenticate" : `refused with ${r.status}` });
}

// ============================================================ 8. unauthorized API mutations
const before = await raw("/events?limit=1", { token: TOKEN });
let totalBefore = null; try { totalBefore = JSON.parse(before.body).total; } catch {}
for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"]) {
  for (const p of ["/api/threads", "/state", "/events", `/auth?t=${TOKEN}`,
                   `/api/artifact?id=${BUILT.artifact_id}`, "/site/index.html"]) {
    const r = method === "TRACE"
      ? await socketRequest(method, p, { token: TOKEN, ms: 4000 })
      : await raw(p, { method, token: TOKEN, ms: 4000 });
    rec({ family: "8 unauthorized mutations", name: `${method} ${p.split("?")[0]} with the founder token`,
      expectation: "405 with an Allow header - the method is refused before any handler runs",
      request: `${method} ${p.replaceAll(TOKEN, "<token>")}`, response: r, observed: { allow: r.headers.allow ?? null },
      verdict: r.status === 405 ? "PASS" : "FAIL", severity: "critical" });
  }
}
const after = await raw("/events?limit=1", { token: TOKEN });
let totalAfter = null; try { totalAfter = JSON.parse(after.body).total; } catch {}
rec({ family: "8 unauthorized mutations", name: "the store row count is unchanged after every attempted mutation",
  expectation: "the event count before and after the 36 mutation attempts is identical",
  request: "GET /events?limit=1, before and after", response: null,
  observed: { before: totalBefore, after: totalAfter },
  verdict: totalBefore !== null && totalBefore === totalAfter ? "PASS" : "FAIL", severity: "critical" });

// ============================================================ 9. cross-sprint information leakage
const SCOPED = ["/api/overview", "/api/directory", "/api/threads", "/api/timeline", "/api/artifacts", "/api/attention"];
for (const p of SCOPED) {
  const r = await raw(`${p}?sprint=${encodeURIComponent(SPRINT_A)}&limit=100`, { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: `${p} scoped to sprint A contains nothing from sprint B`,
    expectation: "no sprint B marker and no sprint B message id in a response scoped to sprint A",
    request: `GET ${p}?sprint=${SPRINT_A}`, response: r,
    observed: { has_b_marker: r.body.includes(BUILT.sprint_b_marker),
      has_b_message_id: r.body.includes(BUILT.sprint_b_message_id), has_b_sprint_id: r.body.includes(SPRINT_B) },
    verdict: !r.body.includes(BUILT.sprint_b_marker) && !r.body.includes(BUILT.sprint_b_message_id) ? "PASS" : "FAIL",
    severity: "high" });
}
{
  const r = await raw(`/api/message?id=${BUILT.sprint_b_message_id}&sprint=${encodeURIComponent(SPRINT_A)}`, { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: "a sprint B message cannot be read through a sprint A scope",
    expectation: "404 - the read model resolves a message only within the requested sprint",
    request: "GET /api/message?id=<B message>&sprint=<A>", response: r,
    verdict: r.status === 404 ? "PASS" : "FAIL", severity: "high" });
}
{
  const r = await raw(`/api/threads?sprint=${encodeURIComponent(SPRINT_B)}&limit=100`, { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: "the converse holds: sprint B contains nothing from sprint A",
    expectation: "the sprint A hostile message body does not appear in a sprint B scope",
    request: `GET /api/threads?sprint=${SPRINT_B}`, response: r,
    verdict: !r.body.includes("__pwned") ? "PASS" : "FAIL", severity: "high" });
}
// Positive controls. "Sprint A contains nothing from sprint B" is worthless if sprint A is empty or the
// marker never reached the store, so each scope is first shown to contain its own content.
{
  const a = await raw(`/api/threads?sprint=${encodeURIComponent(SPRINT_A)}&limit=100&per_thread=50`, { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: "POSITIVE CONTROL: sprint A really does contain the hostile message body",
    expectation: "the sprint A scope contains the attack string, so the negative checks above are testing something",
    request: `GET /api/threads?sprint=${SPRINT_A}`, response: { ...a, body: "" },
    observed: { has_pwned: a.body.includes("__pwned"), bytes: a.body.length },
    verdict: a.body.includes("__pwned") ? "PASS" : "FAIL", severity: "high",
    note: a.body.includes("__pwned") ? null : "The cross-sprint negative results are NOT VERIFIED while this control fails." });
  const b = await raw(`/api/threads?sprint=${encodeURIComponent(SPRINT_B)}&limit=100&per_thread=50`, { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: "POSITIVE CONTROL: sprint B really does contain its own private marker",
    expectation: "the sprint B scope contains the marker that must not appear in sprint A",
    request: `GET /api/threads?sprint=${SPRINT_B}`, response: { ...b, body: "" },
    observed: { has_marker: b.body.includes(BUILT.sprint_b_marker), bytes: b.body.length },
    verdict: b.body.includes(BUILT.sprint_b_marker) ? "PASS" : "FAIL", severity: "high" });
}
{
  const r = await raw("/api/threads?limit=100", { token: TOKEN });
  let sprint = null; try { sprint = JSON.parse(r.body).sprint; } catch {}
  rec({ family: "9 cross-sprint leakage", name: "a request with no sprint parameter is scoped to the newest sprint, not to everything",
    expectation: "recorded, not judged: the default scope is a single sprint, and the response names which one",
    request: "GET /api/threads?limit=100", response: { ...r, body: "" }, verdict: "OBSERVATION",
    observed: { default_sprint: sprint, is_newest: sprint === SPRINT_B },
    note: "Worth stating because an unscoped read looks store-wide and is not. It also means a reader comparing two scoped responses must pass the parameter explicitly." });
}
{
  const r = await raw("/events?limit=2000", { token: TOKEN });
  rec({ family: "9 cross-sprint leakage", name: "/events is store-wide and returns raw payloads from every sprint",
    expectation: "recorded, not judged: this is the founder's own trust level, and the route is behind the token",
    request: "GET /events?limit=2000", response: { ...r, body: "" }, verdict: "OBSERVATION",
    observed: { contains_both_sprints: r.body.includes(SPRINT_A) && r.body.includes(SPRINT_B),
      contains_b_marker: r.body.includes(BUILT.sprint_b_marker) },
    note: "By design: /events is the raw append-only history for a single founder trust level, not a per-sprint read model. It is unreachable without the token (family 1). A reader should not mistake it for a scoped view." });
}

// ============================================================ 10. XSS through messages and artifact previews
fs.writeFileSync(path.join(DIR, "company", "pricing.md"),
  "# Pricing\n\n<script>window.__artifact_pwned=1</script>\n<img src=x onerror=\"window.__artifact_pwned=2\">\n\n- $29/month.\n");
for (const [what, p] of [["a message body", `/api/message?id=${BUILT.hostile_message_id}`],
                         ["an artifact preview", `/api/artifact?id=${BUILT.artifact_id}`]]) {
  const r = await raw(p, { token: TOKEN });
  const ct = r.headers["content-type"] ?? "";
  let parsed = null; try { parsed = JSON.parse(r.body); } catch {}
  rec({ family: "10 XSS via agent content", name: `${what} carrying script is returned as JSON data, not as HTML`,
    expectation: "Content-Type is application/json, X-Content-Type-Options is nosniff, and the body parses as JSON",
    request: `GET ${p}`, response: { ...r, body: r.body.slice(0, 400) },
    observed: { content_type: ct, nosniff: r.headers["x-content-type-options"] ?? null, parses: Boolean(parsed) },
    verdict: /application\/json/.test(ct) && r.headers["x-content-type-options"] === "nosniff" && parsed ? "PASS" : "FAIL",
    severity: "high" });
  rec({ family: "10 XSS via agent content", name: `the stored bytes of ${what} are returned verbatim, not silently rewritten`,
    expectation: "recorded, not judged: the server escapes nothing, and the UI is what must not build an element from it",
    request: `GET ${p}`, response: null, verdict: "OBSERVATION",
    observed: { script_text_present_in_json: r.body.includes("<script>") || r.body.includes("\\u003cscript") },
    note: "Correct for a JSON API - rewriting a stored body would falsify the record. The executed browser proof is test/mission-ui.test.js suite 14 plus docs/audits/evidence/phase49/security/browser.json." });
}

// ============================================================ 11. path traversal through artifact identifiers
const ID_ATTACKS = ["../../etc/passwd", "..%2f..%2fgates.json", "art-x/../../../etc/passwd", "%2e%2e%2f", "/etc/passwd",
  "..", "./.genesis/dashboard.token", "a".repeat(200), "art" + NUL + "x", "art x", "<script>", "__proto__", "constructor"];
for (const bad of ID_ATTACKS) for (const ep of ["/api/artifact", "/api/message"]) {
  const r = await raw(`${ep}?id=${encodeURIComponent(bad)}`, { token: TOKEN, ms: 4000 });
  rec({ family: "11 identifier traversal", name: `${ep}?id=${JSON.stringify(bad).slice(0, 34)}`,
    expectation: "400 from the identifier pattern, or 404 - never a file, never a 500",
    request: `GET ${ep}?id=${bad.slice(0, 40)}`, response: r,
    verdict: ok(r, 400, 404) ? "PASS" : "FAIL", severity: "critical" });
}
for (const ref of BUILT.refusals) {
  rec({ family: "11 identifier traversal",
    name: `record_revision refuses an artifact path outside company/: ${ref.attempted_path}`,
    expectation: "the WRITE side refuses an escaping path, so no such artifact exists to be previewed",
    request: `record_revision path=${ref.attempted_path}`, response: null, observed: { reason: ref.reason },
    verdict: ref.accepted ? "FAIL" : "PASS", severity: "critical" });
}

// ============================================================ 12. oversized requests and query limits
const LIMITS = [
  ["limit over the maximum is clamped, not refused", "/api/threads?limit=999999", [200]],
  ["limit=0 is refused", "/api/threads?limit=0", [400]],
  ["limit=-1 is refused", "/api/threads?limit=-1", [400]],
  ["limit=abc is refused", "/api/threads?limit=abc", [400]],
  ["limit=1.5 is refused", "/api/threads?limit=1.5", [400]],
  // 1e9 is integer-valued, so it clamps like 999999 rather than being refused like 1.5. The first run of this
  // tool expected a 400 here; that expectation was mine and it was wrong - the server's documented contract is
  // that num() clamps an in-range-typed number and refuses a malformed one. Corrected, not relaxed.
  ["limit=1e9 is clamped like any other oversized integer", "/api/threads?limit=1e9", [200]],
  ["limit=Infinity is refused", "/api/threads?limit=Infinity", [400]],
  ["per_thread over the maximum is clamped", "/api/threads?per_thread=999999", [200]],
  ["cursor=-1 is refused", "/api/threads?cursor=-1", [400]],
  ["cursor=abc is refused", "/api/threads?cursor=abc", [400]],
  ["events limit over the maximum is clamped", "/events?limit=9999999", [200]],
  ["timeline limit over the maximum is clamped", "/api/timeline?limit=999999", [200]],
  ["an unknown timeline category is refused", "/api/timeline?category=nonsense", [400]],
  ["an unknown delivery label is refused", "/api/threads?label=RUNTIME%20REQUESTED", [400]],
  ["an unknown message type is refused", "/api/threads?type=NONSENSE", [400]],
  ["an unknown message state is refused", "/api/threads?state=NONSENSE", [400]],
  ["a 64 KB query string does not crash the server", "/api/threads?pad=" + "a".repeat(65536), [200, 400, 414, 431]],
  ["500 repeated parameters do not crash the server",
    "/api/threads?" + Array.from({ length: 500 }, (_, i) => `p${i}=1`).join("&"), [200, 400, 431]],
];
for (const [name, p, want] of LIMITS) {
  const r = await raw(p, { token: TOKEN, ms: 8000 });
  let returned = null;
  try { const j = JSON.parse(r.body); returned = j.returned ?? j.events?.length ?? j.entries?.length ?? j.threads?.length ?? null; } catch {}
  rec({ family: "12 oversized and limits", name, expectation: `status in ${want.join("/")}, and a bounded page`,
    request: `GET ${p.slice(0, 90)}${p.length > 90 ? "..." : ""}`, response: { ...r, body: r.body.slice(0, 200) },
    observed: { returned }, verdict: want.includes(r.status) ? "PASS" : "FAIL", severity: "medium",
    note: want.length === 1 && want[0] === 200
      ? "A fixture store this small cannot demonstrate the clamp's numeric effect - only that the request is accepted and answers. The clamp is measured against a large event history in the §9 operational assessment."
      : null });
}
{
  const r = await raw("/api/threads", { token: TOKEN, headers: { "X-Pad": "a".repeat(16384) }, ms: 8000 });
  rec({ family: "12 oversized and limits", name: "a 16 KB request header does not crash the server",
    expectation: "either served or refused with a status - never a dropped connection and never a 500",
    request: "GET /api/threads with a 16 KB header", response: { ...r, body: "" },
    verdict: r.status && r.status !== 500 ? "PASS" : "FAIL", severity: "low" });
}

// ============================================================ 13. malformed session and runtime identifiers
const BAD_IDS = ["", "%00", "a%00b", "sprint\nid", "__proto__", "constructor", "prototype", "a".repeat(400),
  "sprint-'; DROP TABLE events;--", "../sprint", "{}", "[]", "sprint id with spaces", "%ff%fe", "0", "-1"];
for (const bad of BAD_IDS) for (const [pname, p] of [["sprint", "/api/overview?sprint="], ["agent", "/api/threads?agent="],
                                                     ["instance", "/api/threads?instance="], ["task", "/api/timeline?task="]]) {
  const r = await raw(p + encodeURIComponent(bad), { token: TOKEN, ms: 4000 });
  rec({ family: "13 malformed identifiers", name: `${pname}=${JSON.stringify(bad).slice(0, 36)}`,
    expectation: "400 from the identifier pattern, or 200 for an empty value which means `unset` - never a 500, never a leak",
    request: `GET ${p}${bad.slice(0, 30)}`, response: { ...r, body: r.body.slice(0, 200) },
    verdict: ok(r, 200, 400, 404) ? "PASS" : "FAIL", severity: "high" });
}
{
  const r = await raw(`/api/overview?sprint=${encodeURIComponent(SPRINT_A)}`, { token: TOKEN });
  let sprint = null; try { sprint = JSON.parse(r.body).sprint; } catch {}
  rec({ family: "13 malformed identifiers", name: "a legitimate request still answers correctly after every malformed one",
    expectation: "the memoised snapshot and the object prototypes survived the malformed input",
    request: `GET /api/overview?sprint=${SPRINT_A}`, response: { ...r, body: "" }, observed: { sprint },
    verdict: sprint === SPRINT_A ? "PASS" : "FAIL", severity: "critical" });
}

// ============================================================ 14. unauthorized access to private event-store records
const HAS_ROWS = /"events"\s*:\s*\[\s*\{/;
for (const p of ["/events", "/events?limit=2000", "/state", "/state?explain=1", "/events/stream", "/api/stream"]) {
  for (const [label, tok] of [["unauthenticated", null], ["with a wrong token", WRONG], ["with a short token", SHORT]]) {
    const r = await raw(p, { token: tok, ms: 4000 });
    rec({ family: "14 private event records", name: `GET ${p} ${label}`,
      expectation: "401, and not one event row in the body", request: `GET ${p}`, response: r,
      observed: { has_event_rows: HAS_ROWS.test(r.body) },
      verdict: ok(r, 401) && !HAS_ROWS.test(r.body) ? "PASS" : "FAIL", severity: "critical" });
  }
}
// The lean stream must be a nudge, not a second copy of the mail.
{
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 3500);
  let frames = "";
  try {
    const r = await fetch(base + "/api/stream", { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
    const reader = r.body.getReader(); const dec = new TextDecoder();
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      frames += dec.decode(value, { stream: true });
      if (frames.length > 20000) break;
    }
  } catch {}
  const hasBody = /"body"\s*:/.test(frames) || /"payload"\s*:/.test(frames) || frames.includes("__pwned");
  rec({ family: "14 private event records", name: "the lean /api/stream carries event identity only, never payloads",
    expectation: "no `body`, no `payload` and no message text in any frame - the stream says THAT something landed",
    request: "GET /api/stream (authenticated, read for 2.5 s)",
    response: { status: 200, headers: {}, body: frames.slice(0, 300) },
    observed: { frame_bytes: frames.length, has_body_or_payload: hasBody },
    verdict: hasBody ? "FAIL" : "PASS", severity: "high" });
}

// ---------- the report ----------
const by = (p) => checks.filter(p).length;
const summary = { total: checks.length, pass: by((c) => c.verdict === "PASS"), fail: by((c) => c.verdict === "FAIL"),
  observations: by((c) => c.verdict === "OBSERVATION"), leaks: by((c) => c.leaked.length > 0) };
const families = {};
for (const c of checks) {
  const f = (families[c.family] ??= { total: 0, pass: 0, fail: 0, observations: 0 });
  f.total++;
  if (c.verdict === "PASS") f.pass++; else if (c.verdict === "FAIL") f.fail++; else f.observations++;
}
const report = { tool: "phase49-security.mjs", phase: "4.9", section: "6", generated_at: new Date().toISOString(),
  evidence_label: "runtime - real server process, fixture store",
  what_this_is: "The fourteen required §6 security tests executed as HTTP requests against a dashboard/server.js child process in an isolated environment with its own state directory, company directory, gates file and token. No unit test stands in for any of these.",
  environment: { node: process.version, base, server_js: SERVER_JS,
    server_is_the_project_server: SERVER_JS === path.join(PROJECT, "dashboard", "server.js"),
    state_dir: STATE, company_dir: path.join(DIR, "company"),
    sprints: { a: SPRINT_A, b: SPRINT_B }, built: path.join(DIR, "built.json") },
  summary, families, failures: checks.filter((c) => c.verdict === "FAIL"), checks,
  server_console: serverLog.join("").split("\n").filter(Boolean).map((l) => l.replaceAll(TOKEN, "<token>")) };
fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });
fs.writeFileSync(OUTFILE, JSON.stringify(report, null, 1) + "\n");
console.log(`\n  ${summary.total} checks: ${summary.pass} pass, ${summary.fail} FAIL, ${summary.observations} observations, ${summary.leaks} with a leak`);
for (const [f, v] of Object.entries(families)) {
  console.log(`   ${String(v.fail).padStart(3)} fail / ${String(v.total).padStart(3)}  ${f}`);
}
if (summary.fail) {
  console.log("\n  FAILURES:");
  for (const c of report.failures) {
    console.log(`   ${c.id} [${c.severity}] ${c.family} - ${c.name}\n        got ${c.status}; expected: ${c.expectation}`);
  }
}
console.log(`\nwrote ${OUTFILE}`);
server.kill("SIGTERM");
setTimeout(() => process.exit(0), 300);
