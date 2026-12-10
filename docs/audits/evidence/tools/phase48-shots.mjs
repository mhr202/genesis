// Screenshots of the real Mission Control UI, driven through Chrome's DevTools protocol so that what is
// captured is the page a founder sees — the same HTML, CSS and JS, served by dashboard/server.js from a real
// store, with the token boundary in force.
//
//   node docs/audits/evidence/tools/phase48-shots.mjs <demoDir> <outDir>
//
// It starts its own dashboard server on a free loopback port with a one-process token, exchanges that token
// for the session cookie through /auth exactly as a browser does, then walks the six views and opens one
// thread, one message and one artifact. Every shot is accompanied in index.json by the step that produced it
// and by what the page reported at that moment, so a reader can tie a picture to the records in the export
// named by `records` in index.json rather than taking the picture's word for it.
//
// Chrome is driven, never trusted to decide anything: no shot is taken while the view still reads "Reading the
// store…", and a step that cannot find what it was told to click fails loudly instead of photographing nothing.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUT = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!DIR || !OUT) { console.error("usage: node phase48-shots.mjs <demoDir> <outDir>"); process.exit(2); }
const STATE = [path.join(DIR, "state"), path.join(DIR, ".genesis")].find((d) => fs.existsSync(path.join(d, "genesis.db")));
if (!STATE) { console.error(`no genesis.db under ${DIR}/state or ${DIR}/.genesis`); process.exit(2); }
const COMPANY = path.join(DIR, "company");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(CHROME)) { console.error(`no Chrome at ${CHROME} (set CHROME=)`); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the dashboard under test ----------
const PORT = await freePort();
const TOKEN = randomBytes(24).toString("hex");
const server = spawn(process.execPath, ["dashboard/server.js"], { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) break; } catch {}
  await sleep(100);
}

// ---------- Chrome ----------
const CPORT = await freePort();
const profile = path.join(OUT, ".chrome-profile");
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--hide-scrollbars", "--force-color-profile=srgb", "--force-device-scale-factor=2", `--user-data-dir=${profile}`,
  `--remote-debugging-port=${CPORT}`, "--window-size=1440,1000", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
let wsUrl = null;
for (let i = 0; i < 150; i++) {
  try { const r = await fetch(`http://127.0.0.1:${CPORT}/json/version`); if (r.ok) { wsUrl = (await r.json()).webSocketDebuggerUrl; break; } } catch {}
  await sleep(100);
}
if (!wsUrl) { console.error("Chrome never opened its debugging port"); process.exit(1); }
const targets = await (await fetch(`http://127.0.0.1:${CPORT}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });

let nextId = 0;
const pending = new Map();
const events = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id != null && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
  else events.push(m);
});
const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
await cdp("Page.enable"); await cdp("Runtime.enable");

// Settled means: the view is painted, nothing says it is still reading, and the network has gone quiet.
async function settle(what, tries = 120) {
  for (let i = 0; i < tries; i++) {
    const s = await evaluate(`(() => { const v = document.getElementById("view");
      return { loading: Boolean(v && v.querySelector(".loading")), empty: !v || !v.firstChild,
               err: v && v.querySelector(".err") ? v.querySelector(".err").textContent : null,
               text: v ? v.innerText.slice(0, 200) : "" }; })()`);
    if (!s.loading && !s.empty) return s;
    await sleep(250);
  }
  throw new Error(`the view never settled: ${what}`);
}

const shots = [];
async function shot(name, note, step) {
  const state = await settle(name);
  await sleep(250); // let the last paint flush before the capture
  const r = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  const meta = await evaluate(`({ title: document.title, url: location.href,
    tab: (document.querySelector('[role=tab][aria-selected=true]') || {}).textContent || null,
    meta: (document.getElementById("meta") || {}).innerText || null,
    conn: (document.getElementById("connText") || {}).textContent || null })`);
  shots.push({ file: path.basename(file), name, note, step: step ?? null, ...meta, view_error: state.err, view_text_head: state.text });
  console.log(`  ${path.basename(file).padEnd(34)} ${meta.tab ?? ""}  ${state.err ? "VIEW ERROR: " + state.err : ""}`);
}

// Clicking by what the element SAYS, not by a position: a step that cannot find its target throws.
const clickJs = (sel, idx = 0, label = null) => `(() => {
  const all = [...document.querySelectorAll(${JSON.stringify(sel)})];
  const want = ${label === null ? "null" : JSON.stringify(label)};
  const el = want === null ? all[${idx}] : all.find((e) => e.innerText.includes(want));
  if (!el) throw new Error("nothing matched ${sel.replace(/"/g, "'")}" + (want ? " containing " + want : " at index ${idx}") + " (" + all.length + " candidates)");
  el.click(); return el.innerText.slice(0, 160); })()`;

async function click(sel, { idx = 0, label = null, as } = {}) {
  const what = await evaluate(clickJs(sel, idx, label));
  await sleep(600);
  return `clicked ${as ?? sel}: ${what.replace(/\s+/g, " ").slice(0, 120)}`;
}

// ---------- the walk ----------
await cdp("Page.navigate", { url: `${base}/auth?t=${TOKEN}&next=/mission` });
await sleep(1500);
await shot("01-overview", "Organization Overview as served from the store under test.");
let step = await click("[role=tab]", { label: "Directory", as: "the Directory tab" });
await shot("02-directory", "Agent Organization and Directory: roles, instances and runtime executions kept apart.", step);
step = await click("[role=tab]", { label: "Communication", as: "the Communication tab" });
await shot("03-communication", "Agent Communication Panel: the thread list before a thread is opened.", step);
step = await click(".split .rows button.row", { idx: 0, as: "the first thread in the list" });
await shot("04-thread", "One real thread opened: its messages with sender, recipient, type and delivery label.", step);
step = await click("#msgDetail ~ *, .split > div:last-child .rows button.row", { idx: 0, as: "the first message in the thread" }).catch(async () => await click(".split > div:last-child button.row", { idx: 0, as: "the first message in the thread" }));
await shot("05-message", "One stored message: the body as its sender wrote it, with its delivery and transport history.", step);
step = await click("[role=tab]", { label: "Timeline", as: "the Timeline tab" });
await shot("06-timeline", "Collaboration and Decision Timeline, reconstructed from recorded events.", step);
step = await click("[role=tab]", { label: "Artifacts", as: "the Artifacts tab" });
await shot("07-artifacts", "Artifact Review and Provenance: every artifact with its acceptance state.", step);
step = await click(".rows button.row, table button", { idx: 0, as: "the first artifact" });
await shot("08-artifact", "One artifact: revision history, who accepted which revision, and whether that acceptance still covers the file.", step);
step = await click("[role=tab]", { label: "Attention", as: "the Attention tab" });
await shot("09-attention", "Founder Attention Center: what needs the founder, why, and what the UI can and cannot do about it.", step);

// ---------- what the pictures have to agree with ----------
const api = async (p) => (await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const index = {
  phase: "4.8", generated_at: new Date().toISOString(),
  // The export is named after the demo directory rather than hardcoded: phase48-drift's shots are backed by
  // phase48-drift.json, and an index that named phase48-demo.json would misattribute its own evidence.
  records: `docs/audits/evidence/${path.basename(DIR)}.json`,
  what_this_is: `Screenshots of the running Mission Control UI, with the step that produced each one. The records behind them are docs/audits/evidence/${path.basename(DIR)}.json, exported from the same store.`,
  store: path.join(STATE, "genesis.db"),
  demo_dir: DIR,
  chrome: (await (await fetch(`http://127.0.0.1:${CPORT}/json/version`)).json()).Browser,
  device_scale_factor: 2,
  shots,
  cross_check: { sprints: await api("/api/sprints"), overview_counts: await (async () => {
      // There is no `counts` object on /api/overview; an earlier version read one and recorded null on every
      // run. These are the four groups a reader can hold a screenshot against.
      const o = (await api("/api/overview"))?.overview;
      return o ? { agents: o.agents, tasks: o.tasks, messages: o.messages, signals: o.signals } : null;
    })(),
    threads_total: (await api("/api/threads?limit=1"))?.total ?? null, artifacts: (await api("/api/artifacts"))?.artifacts?.map((a) => ({ artifact_id: a.artifact_id, path: a.path, revision_count: a.revision_count, acceptance: a.acceptance?.state, label: a.acceptance?.label })) ?? null,
    attention: (await api("/api/attention"))?.items?.map((i) => ({ id: i.id, kind: i.kind, severity: i.severity })) ?? null },
};
fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 1) + "\n");
console.log(`wrote ${shots.length} shots and index.json to ${OUT}`);
try { await cdp("Browser.close"); } catch {}
chrome.kill("SIGTERM"); server.kill("SIGTERM");
// Chrome is still flushing its profile as it goes down, so removing it is a courtesy, not a step that is
// allowed to fail the run: the shots and the index are already on disk by here.
setTimeout(() => {
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  catch (e) { console.log(`  (left ${profile}: ${e.code})`); }
  process.exit(0);
}, 800);
