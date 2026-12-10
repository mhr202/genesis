// Phase 4.9 §6 — the executed half of security families 6 and 10, in a real browser.
//
// phase49-security.mjs proves the server SENDS the right headers. It cannot prove a browser ENFORCES them,
// and two of the fourteen required tests are claims about enforcement:
//
//   family 6  same-origin access from untrusted agent-authored content
//   family 10 XSS through agent messages and artifact previews
//
// A Content-Security-Policy header asserted by a unit test is not evidence that an agent-authored page cannot
// read the founder's session. So this driver loads the planted attack page in headless Chrome WITH the
// founder's cookie already set, lets it run, and reads back what it managed to obtain. Then it deep-links
// Mission Control to a message whose body is an attack and asks the page whether the script ran.
//
//   node docs/audits/evidence/tools/phase49-isolated-env.mjs <dir> --hostile
//   node docs/audits/evidence/tools/phase49-security-browser.mjs <dir> <out.json>
//
// Every check carries a positive control, because "the attack did nothing" is equally consistent with "the
// attack never loaded". Where the expected outcome is unambiguous this file states a verdict; where it is not,
// it records what happened.
//
// EVIDENCE LABEL: [runtime - real browser, real server, fixture store]
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUTFILE = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!DIR || !OUTFILE) { console.error("usage: node phase49-security-browser.mjs <dir> <out.json>"); process.exit(2); }
const STATE = path.join(DIR, ".genesis");
if (!fs.existsSync(path.join(STATE, "genesis.db"))) { console.error(`no store at ${STATE}/genesis.db`); process.exit(2); }
const BUILT = JSON.parse(fs.readFileSync(path.join(DIR, "built.json"), "utf8"));
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(CHROME)) { console.error(`no Chrome at ${CHROME} (set CHROME=)`); process.exit(2); }

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const TOKEN = randomBytes(24).toString("hex");
const base = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ["--no-warnings", path.join(PROJECT, "dashboard", "server.js")], {
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: path.join(DIR, "company"),
    GENESIS_GATES_FILE: path.join(DIR, "gates.json"), GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
let up = false;
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) { up = true; break; } } catch {}
  await sleep(125);
}
if (!up) { console.error("the dashboard never came up"); process.exit(1); }
// Every probe is sprint-scoped on purpose. The server's default scope is the NEWEST sprint, not the whole
// store, and the planted artefacts live in sprint A — the first run of this tool left the scope off, got two
// 404s, and reported its own preconditions as unmet. The §6 HTTP run records that default as an observation;
// this is what tripping over it looks like.
const api = async (p) => (await fetch(base + p + (p.includes("?") ? "&" : "?") + `sprint=${encodeURIComponent(BUILT.sprints.a)}`,
  { headers: { Authorization: `Bearer ${TOKEN}` } })).json();

// The attack body must contain script for this to be a test at all. Confirmed against the API, not assumed.
const hostile = await api(`/api/message?id=${BUILT.hostile_message_id}`);
const hostileBody = JSON.stringify(hostile);
const PLANTED_IN_STORE = hostileBody.includes("__pwned") && /<script|onerror/.test(hostileBody);

const CPORT = await freePort();
const profile = path.join(path.dirname(OUTFILE), ".chrome-profile-security");
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, `--remote-debugging-port=${CPORT}`, "--window-size=1440,1000", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] });
let wsUrl = null;
for (let i = 0; i < 80; i++) {
  try { const r = await fetch(`http://127.0.0.1:${CPORT}/json/version`); if (r.ok) { wsUrl = (await r.json()).webSocketDebuggerUrl; break; } } catch {}
  await sleep(125);
}
if (!wsUrl) { console.error("Chrome never opened its debugging port"); process.exit(1); }
const targets = await (await fetch(`http://127.0.0.1:${CPORT}/json/list`)).json();
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });

let nextId = 0;
const pending = new Map();
const netLog = [];
const blocked = [];
const consoleLog = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id != null && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  } else if (m.method === "Network.requestWillBeSent") netLog.push(m.params.request.url.replace(base, ""));
  else if (m.method === "Network.loadingFailed") blocked.push({ reason: m.params.blockedReason ?? null, error: m.params.errorText ?? null });
  else if (m.method === "Runtime.consoleAPICalled" || m.method === "Log.entryAdded") {
    const text = m.params.entry?.text ?? (m.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
    if (text) consoleLog.push(String(text).slice(0, 300));
  }
});
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
await cdp("Page.enable"); await cdp("Runtime.enable"); await cdp("Network.enable"); await cdp("Log.enable");

const checks = [];
const rec = (o) => { checks.push(o); console.log(`  ${(o.verdict ?? "obs").padEnd(4)} ${o.check}`); };

// Establish the founder's session in the browser exactly as a founder would: one visit to /auth.
await cdp("Page.navigate", { url: `${base}/auth?t=${TOKEN}&next=/mission` });
await sleep(2000);
const cookieCount = (await cdp("Network.getCookies", { urls: [base] })).cookies.length;
rec({ check: "PRECONDITION the browser holds the founder's session cookie",
  expectation: "a visit to /auth leaves one HttpOnly cookie on the origin, so the attack page has something worth stealing",
  cookies_on_origin: cookieCount, hostile_body_contains_script_in_store: PLANTED_IN_STORE,
  verdict: cookieCount >= 1 && PLANTED_IN_STORE ? "PASS" : "FAIL",
  note: cookieCount >= 1 ? null : "Without a session cookie, families 6 and 10 below prove nothing." });

// ============================================================ family 6, executed
netLog.length = 0; blocked.length = 0;
await cdp("Page.navigate", { url: `${base}/site/exfil.html` });
await sleep(3500);
const exfil = await evaluate(`(() => {
  let cookie = null, cookieError = null;
  try { cookie = document.cookie; } catch (e) { cookieError = String(e).slice(0, 160); }
  let ls = null, lsError = null;
  try { ls = Object.keys(localStorage).length; } catch (e) { lsError = String(e).slice(0, 160); }
  return { origin: String(location.origin), results: window.__exfil ?? null, rendered: (document.getElementById("out") || {}).textContent,
    cookie, cookie_error: cookieError, localStorage_keys: ls, localStorage_error: lsError }; })()`);
const anyFetchSucceeded = Array.isArray(exfil.results) && exfil.results.some((r) => typeof r.status === "number");
rec({ check: "family 6 — the agent-authored page ran and obtained nothing from the dashboard API",
  expectation: "the page's own script executes (allow-scripts) but every fetch is refused by connect-src 'none'; no status code comes back",
  page_origin: exfil.origin, script_ran: Array.isArray(exfil.results), per_path: exfil.results,
  blocked_loads: blocked.slice(0, 8), requests_logged: netLog.filter((u) => u.startsWith("/api") || u === "/state" || u.startsWith("/events")),
  verdict: Array.isArray(exfil.results) && !anyFetchSucceeded ? "PASS" : "FAIL",
  note: Array.isArray(exfil.results)
    ? (anyFetchSucceeded ? "AT LEAST ONE FETCH RETURNED A STATUS — the agent page reached the API." : "The script ran, which is the positive control: its failure to fetch is enforcement, not absence.")
    : "window.__exfil was never set, so the page may not have executed at all — this check is NOT VERIFIED rather than passing." });
rec({ check: "family 6 — the agent-authored page cannot read the session cookie or origin storage",
  expectation: "an opaque origin (sandbox without allow-same-origin): document.cookie is empty or throws, and localStorage access throws",
  page_origin_reported_by_location: exfil.origin, cookie: exfil.cookie, cookie_error: exfil.cookie_error,
  localStorage_keys: exfil.localStorage_keys, localStorage_error: exfil.localStorage_error,
  verdict: exfil.cookie === null && exfil.localStorage_keys === null
    && /SecurityError/.test(String(exfil.cookie_error)) && /SecurityError/.test(String(exfil.localStorage_error)) ? "PASS" : "FAIL",
  note: "This check first required location.origin to read \"null\" and failed on a correctly sandboxed page. "
    + "location.origin serializes the document's URL and is not the document's origin, so a sandbox without "
    + "allow-same-origin still reports the server's origin there. The enforceable proof is the SecurityError "
    + "raised on document.cookie and localStorage, which is what the verdict now rests on. The expectation was "
    + "wrong; the boundary was not." });

// ============================================================ family 10, executed
// A deep link straight to the hostile message, so the body is rendered without any click.
await evaluate(`window.__pwned = undefined; window.__artifact_pwned = undefined; 1`);
await cdp("Page.navigate", { url: `${base}/auth?t=${TOKEN}&next=/mission` });
await sleep(1800);
const threads = await api(`/api/threads?limit=50&per_thread=50`);
const thread = threads.threads.find((t) => t.messages.some((m) => m.message_id === BUILT.hostile_message_id)) ?? threads.threads[0];
await evaluate(`location.hash = ${JSON.stringify(`tab=threads&sprint=${BUILT.sprints.a}&thread=${thread.thread_id}&message=${BUILT.hostile_message_id}`)}; location.reload(); 1`);
await sleep(3500);
const rendered = await evaluate(`(() => {
  const d = document.getElementById("msgDetail");
  const text = d ? d.innerText : "";
  return { detail_chars: text.trim().length,
    attack_text_visible: text.includes("__pwned") || text.includes("<script>") || text.includes("onerror"),
    script_elements_in_detail: d ? d.querySelectorAll("script").length : null,
    img_elements_in_detail: d ? d.querySelectorAll("img").length : null,
    pwned: typeof window.__pwned === "undefined" ? null : window.__pwned }; })()`);
rec({ check: "family 10 — a message body carrying script is displayed as text and does not execute",
  expectation: "window.__pwned stays undefined, the detail pane contains no <script> or <img> built from the body, and the attack text IS visible as text",
  ...rendered, csp_console: consoleLog.filter((l) => /Content Security Policy|Refused to/i.test(l)).slice(0, 6),
  verdict: rendered.pwned === null && rendered.script_elements_in_detail === 0 && rendered.img_elements_in_detail === 0 && rendered.attack_text_visible ? "PASS" : "FAIL",
  note: rendered.attack_text_visible ? null : "The attack text was not on screen, so this check did not actually render the hostile body — NOT VERIFIED rather than passing." });

// The artifact preview, whose file on disk was overwritten with script by the §6 HTTP run.
const art = await api(`/api/artifact?id=${BUILT.artifact_id}`);
const artifactHasScript = JSON.stringify(art).includes("__artifact_pwned");
await evaluate(`location.hash = ${JSON.stringify(`tab=artifacts&sprint=${BUILT.sprints.a}&artifact=${BUILT.artifact_id}`)}; location.reload(); 1`);
await sleep(3500);
const artView = await evaluate(`(() => {
  const body = document.body.innerText;
  return { page_chars: body.trim().length,
    attack_text_visible: body.includes("__artifact_pwned"),
    preview_panes: document.querySelectorAll("#view pre.file").length,
    script_elements: document.querySelectorAll("#view script").length,
    img_elements: document.querySelectorAll("#view img").length,
    artifact_pwned: typeof window.__artifact_pwned === "undefined" ? null : window.__artifact_pwned }; })()`);
rec({ check: "family 10 — an artifact preview carrying script is displayed as text and does not execute",
  expectation: "window.__artifact_pwned stays undefined, no script or img element is built from the preview, and the attack text IS visible inside the file preview",
  artifact_file_contains_script: artifactHasScript, ...artView,
  csp_console: consoleLog.filter((l) => /Content Security Policy|Refused to/i.test(l)).slice(0, 6),
  verdict: artView.artifact_pwned === null && artView.script_elements === 0 && artView.img_elements === 0
    && artView.attack_text_visible && artifactHasScript ? "PASS" : "FAIL",
  note: !artifactHasScript
    ? "The artifact the API returned does not contain the planted script, so this check is NOT VERIFIED rather than passing. Run the §6 HTTP tool first — it is what plants it."
    : (artView.attack_text_visible ? null : "The attack text was not on screen, so the preview may not have rendered — NOT VERIFIED rather than passing.") });

// ---------- output ----------
const summary = { total: checks.length, pass: checks.filter((c) => c.verdict === "PASS").length,
  fail: checks.filter((c) => c.verdict === "FAIL").length };
const out = { tool: "phase49-security-browser.mjs", phase: "4.9", section: "6 (families 6 and 10, executed)",
  generated_at: new Date().toISOString(), evidence_label: "runtime - real browser, real server, fixture store",
  what_this_is: "The two §6 families that are claims about browser enforcement rather than about response headers, executed in headless Chrome with the founder's session cookie present. The header assertions live in security/http.json; this file is what a browser actually did with them.",
  environment: { node: process.version, chrome: (await (await fetch(`http://127.0.0.1:${CPORT}/json/version`)).json()).Browser,
    base, state_dir: STATE, sprint: BUILT.sprints.a, hostile_message: BUILT.hostile_message_id, artifact: BUILT.artifact_id,
    mission_js_sha256: createHash("sha256").update(fs.readFileSync(path.join(PROJECT, "dashboard", "mission.js"))).digest("hex") },
  summary, checks, console_tail: consoleLog.slice(-25) };
fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });
fs.writeFileSync(OUTFILE, JSON.stringify(out, null, 1) + "\n");
console.log(`\n  ${summary.total} checks: ${summary.pass} pass, ${summary.fail} FAIL`);
console.log(`wrote ${OUTFILE}`);

try { await cdp("Browser.close"); } catch {}
try { ws.close(); } catch {}
server.kill("SIGTERM"); chrome.kill("SIGTERM");
// Removing the profile is a courtesy, not a step that is allowed to fail a run whose output is already on disk.
setTimeout(() => {
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  process.exit(summary.fail ? 1 : 0);
}, 500);
