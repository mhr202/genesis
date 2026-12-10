// Phase 4.9 §8 — real-browser verification of the deep-link and filter findings (F5, F1).
//
// The §8 unit tests mount dashboard/mission.js against a hand-written DOM shim. Two of the five findings those
// tests surfaced depend on timing a shim could plausibly get wrong: F5 is caused by a queueMicrotask running
// before the pane is attached to the document, and F1 is about what ends up in location.hash. A claim about
// either one is only worth making if a real browser agrees, so this driver checks both in headless Chrome
// against the real dashboard server, reading a real store.
//
//   node docs/audits/evidence/tools/phase49-deeplink.mjs <demoDir> <outFile.json>
//
// It reports, per check, what the page did — not a verdict about what it should have done. Run it against the
// current working tree and against `git stash`ed or checked-out earlier bytes to compare.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUTFILE = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!DIR || !OUTFILE) { console.error("usage: node phase49-deeplink.mjs <demoDir> <outFile.json>"); process.exit(2); }
const STATE = [path.join(DIR, "state"), path.join(DIR, ".genesis")].find((d) => fs.existsSync(path.join(d, "genesis.db")));
if (!STATE) { console.error(`no genesis.db under ${DIR}/state or ${DIR}/.genesis`); process.exit(2); }
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(CHROME)) { console.error(`no Chrome at ${CHROME} (set CHROME=)`); process.exit(2); }

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const TOKEN = randomBytes(24).toString("hex");
const server = spawn(process.execPath, ["--no-warnings", path.join(PROJECT, "dashboard", "server.js")], {
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: path.join(DIR, "company"), GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) break; } catch {}
  await sleep(125);
}
const api = async (p) => (await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();

const CPORT = await freePort();
const profile = path.join(path.dirname(OUTFILE), ".chrome-profile-deeplink");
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
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id != null && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
  else if (m.method === "Network.requestWillBeSent") netLog.push(m.params.request.url.replace(base, ""));
});
const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
await cdp("Page.enable"); await cdp("Runtime.enable"); await cdp("Network.enable");

// The records under test, read from the same store the page reads.
const sprints = await api("/api/sprints");
const sprint = fs.existsSync(path.join(DIR, "sprint_id")) ? fs.readFileSync(path.join(DIR, "sprint_id"), "utf8").trim() : sprints.current;
const threads = await api(`/api/threads?sprint=${encodeURIComponent(sprint)}&limit=50`);
const target = threads.threads.find((t) => t.messages.length > 1) ?? threads.threads[0];
const msg = target.messages.at(-1).message_id;

await cdp("Page.navigate", { url: `${base}/auth?t=${TOKEN}&next=/mission` });
await sleep(1800);

const checks = [];
// ---- F5: a deep link straight to a message, with no click anywhere.
netLog.length = 0;
await evaluate(`location.hash = ${JSON.stringify(`tab=threads&sprint=${sprint}&thread=${target.thread_id}&message=${msg}`)}; location.reload(); 1`);
await sleep(3000);
const deep = await evaluate(`(() => { const d = document.getElementById("msgDetail");
  return { pane_exists: Boolean(document.getElementById("threadPane")), detail_exists: Boolean(d),
    detail_chars: d ? d.innerText.trim().length : 0, detail_head: d ? d.innerText.trim().slice(0, 120) : null,
    hash: location.hash }; })()`);
checks.push({ check: "F5 — #thread=&message= deep link loads the message detail", target_thread: target.thread_id, target_message: msg,
  api_message_requested: netLog.some((u) => u.startsWith("/api/message")), requests_after_navigate: netLog.filter((u) => u.startsWith("/api/")), ...deep });

// ---- F2/F4: read the open thread the deep link left on screen, before anything reloads the page.
// The selector is the whole document because the pane's own id is not what mission.js names it; a chip that
// reads as one of the nine delivery labels is a label chip wherever it sits.
const says = await evaluate(`(() => { const chips = [...document.querySelectorAll(".chip")].map((c) => ({ text: c.textContent, title: c.getAttribute("title") }));
  return { chips, pane_notes: [...document.querySelectorAll(".note")].map((p) => p.textContent) }; })()`);
checks.push({ check: "F2 — delivery-label chips in the message list carry their definition",
  label_chips: says.chips.filter((c) => /^(QUEUED|TRANSPORT REQUESTED|RUNTIME STARTED|RUNTIME ACCEPTED|DELIVERED|ACKNOWLEDGED|FAILED|EXPIRED|ESCALATED)$/.test(c.text)),
  pane_notes: says.pane_notes });

// ---- F1: a filter chosen in the UI must survive a reload, which means it must be in the hash.
const sel = await evaluate(`(() => { const s = [...document.querySelectorAll("select")].find((x) => x.getAttribute("aria-label") === "Delivery label");
  if (!s) return { found: false }; const want = [...s.options].map((o) => o.value).find((v) => v); s.value = want;
  s.dispatchEvent(new Event("change", { bubbles: true })); return { found: true, chose: want }; })()`);
await sleep(1500);
const afterFilter = await evaluate(`({ hash: location.hash, rows: document.querySelectorAll("#view .rows .row").length })`);
await evaluate(`location.reload(); 1`); await sleep(2500);
const afterReload = await evaluate(`(() => { const s = [...document.querySelectorAll("select")].find((x) => x.getAttribute("aria-label") === "Delivery label");
  return { hash: location.hash, select_value: s ? s.value : null, rows: document.querySelectorAll("#view .rows .row").length }; })()`);
checks.push({ check: "F1 — a chosen filter is in the URL and survives a reload", ...sel,
  hash_after_choosing: afterFilter.hash, rows_after_choosing: afterFilter.rows,
  hash_after_reload: afterReload.hash, select_value_after_reload: afterReload.select_value, rows_after_reload: afterReload.rows });


const out = { tool: "phase49-deeplink.mjs", generated_at: new Date().toISOString(),
  chrome: (await (await fetch(`http://127.0.0.1:${CPORT}/json/version`)).json()).Browser,
  node: process.version, demo_dir: DIR, state_dir: STATE, sprint,
  mission_js_sha256: (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(path.join(PROJECT, "dashboard", "mission.js"))).digest("hex"),
  note: "Each entry records what the page did. It contains no verdict; compare runs across revisions of dashboard/mission.js.",
  checks };
fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });
fs.writeFileSync(OUTFILE, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(checks, null, 2));
try { await cdp("Browser.close"); } catch {}
chrome.kill("SIGTERM"); server.kill("SIGTERM");
setTimeout(() => {
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  catch (e) { console.log(`  (left ${profile}: ${e.code})`); }
  process.exit(0);
}, 800);
