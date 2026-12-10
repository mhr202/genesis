// Phase 4.9 §9 — operational reliability measurement.
//
//   node docs/audits/evidence/tools/phase49-performance.mjs <workDir> <out.json> [--sizes 2000,10000,50000,100000]
//
// Two stores are measured, and they are not the same kind of thing:
//
//   1. The REAL Scenario A store, at its real size, read-only. Every number taken from it is a measurement of
//      the system doing what it actually did. Pass its directory as GENESIS_P49_REAL_STATE.
//   2. A SYNTHETIC LOAD FIXTURE built in <workDir>, grown to each requested size. This is the mandate's
//      "substantially larger event history". It is not evidence of agent behaviour and is never cited as such
//      — §5 allows deterministic injection provided it is distinguished from genuine runtime behaviour, and
//      this file carries the distinction in every record it writes.
//
// The fixture is written through store.append(), the real append path, so the schema, the hash chain, the
// payload sizes and the file growth are all authentic. What is synthetic is the REASONING behind the events,
// not their shape. Nothing is inserted as a raw row.
//
// EVIDENCE LABEL per measurement: "measured-real" (Scenario A's store), "measured-fixture" (the load store),
// or "not-available" (a number that cannot be obtained honestly; it is recorded as unavailable rather than
// estimated).
//
// This tool measures and writes numbers. It does not decide whether a number is acceptable; that judgement is
// the report's, made from these numbers in the open.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const WORK = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUT = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!WORK || !OUT) { console.error("usage: node phase49-performance.mjs <workDir> <out.json> [--sizes a,b,c]"); process.exit(2); }
const sizesArg = process.argv.indexOf("--sizes");
const SIZES = (sizesArg > 0 && process.argv[sizesArg + 1] ? process.argv[sizesArg + 1] : "2000,10000,50000,100000")
  .split(",").map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
const REAL_STATE = process.env.GENESIS_P49_REAL_STATE ? path.resolve(process.env.GENESIS_P49_REAL_STATE) : null;

const { openStore } = await import(path.join(PROJECT, "mcp", "store.js"));

// ---------------------------------------------------------------------------
// Timing. Every figure is the MEDIAN of n runs plus the min and max, because a single wall-clock sample on a
// laptop with other work on it is not a measurement. The sample count is recorded next to the number.
function timed(label, fn, { runs = 5 } = {}) {
  const ms = [];
  let out;
  for (let i = 0; i < runs; i++) { const t = process.hrtime.bigint(); out = fn(); ms.push(Number(process.hrtime.bigint() - t) / 1e6); }
  const sorted = [...ms].sort((a, b) => a - b);
  return { label, runs, median_ms: +sorted[Math.floor(runs / 2)].toFixed(2), min_ms: +sorted[0].toFixed(2), max_ms: +sorted[runs - 1].toFixed(2), out };
}
const rss = () => ({ rss_mb: +(process.memoryUsage().rss / 1048576).toFixed(1), heap_used_mb: +(process.memoryUsage().heapUsed / 1048576).toFixed(1) });
const dbBytes = (dir) => ["genesis.db", "genesis.db-wal", "genesis.db-shm"]
  .reduce((n, f) => n + (fs.existsSync(path.join(dir, f)) ? fs.statSync(path.join(dir, f)).size : 0), 0);

// The operations §9 asks about, each named with the code that performs it so a reader can go and look. These
// are the whole-store folds: the ones whose cost is a function of total history rather than of the answer.
function storeOps(store, sprintId) {
  return [
    timed("store.count()", () => store.count()),
    timed("store.events({limit:1e6}) — the full scan projection() performs (mcp/store.js:506)", () => store.events({ limit: 1_000_000 }).length, { runs: 3 }),
    timed("store.events({kind:'lifecycle',limit:1e6}) — the scan messaging/transport/collaboration each repeat", () => store.events({ kind: "lifecycle", limit: 1_000_000 }).length, { runs: 3 }),
    timed("store.events({sprintId,limit:1e5}) — the scan every list_* tool performs (mcp/actions.js:351+)", () => store.events({ sprintId, limit: 100_000 }).length, { runs: 3 }),
    // projection() is memoised against the log head (mcp/store.js). Both halves of that are measurements worth
    // having, so both are taken: the COLD build, with the harness clearing the memo key before each run so the
    // full fold really happens, and the MEMO HIT, which is what the second and later calls inside one dashboard
    // request now cost. Clearing `_projKey` is the harness reaching into a private field on purpose; nothing in
    // the system does this.
    timed("store.projection() — cold build, memo defeated by the harness (dashboard/server.js:276,335,388)",
      () => { store._projKey = null; return Object.keys(store.projection()).length; }, { runs: 3 }),
    timed("store.projection() — memo hit, the repeat call inside one dashboard request", () => Object.keys(store.projection()).length, { runs: 5 }),
    timed("store.head() — the aggregate /api/sprints and the SSE handshake now read instead", () => store.head().last_seq),
    timed("store.sprintIds() — the indexed GROUP BY /api/sprints now reads instead of a projection", () => store.sprintIds().length),
    timed("store.verifyChain() — rehashes every event (mcp/store.js:308), called by ping", () => store.verifyChain().ok, { runs: 3 }),
    timed("store.events({sinceSeq:last-50,limit:5000}) — the /events stream increment (dashboard/server.js:166)", () => store.events({ sinceSeq: Math.max(0, store.count() - 50), limit: 5000 }).length),
  ].map(({ out, ...m }) => ({ ...m, result: typeof out === "number" || typeof out === "boolean" ? out : null }));
}

// ---------------------------------------------------------------------------
// The synthetic load fixture. The kind mix is taken from the Scenario A store's real distribution so the
// fixture stresses the same code paths in the same proportion: lifecycle 51%, action 27%, gate 19%, feed 3%.
function growFixture(store, sprintId, target, onProgress) {
  const start = store.count();
  if (start >= target) return 0;
  const mix = [["lifecycle", 51], ["action", 27], ["gate", 19], ["feed", 3]];
  const pick = (i) => { let n = i % 100; for (const [k, w] of mix) { if (n < w) return k; n -= w; } return "lifecycle"; };
  let written = 0;
  // One transaction per batch: appending 100k events one transaction at a time measures SQLite's fsync, not
  // the store. Batching is how the system itself writes during a tool call (store.tx).
  const BATCH = 500;
  while (store.count() < target) {
    const n = Math.min(BATCH, target - store.count());
    store.tx(() => {
      for (let i = 0; i < n; i++) {
        const seq = store.count() + i;
        const kind = pick(seq);
        store.appendInTx({
          kind, sprint_id: sprintId, task_id: "load-task",
          // Each kind has to satisfy validateEvent (mcp/store.js:121) — a gate without a valid
          // payload.level/decision is refused, which is the point of going through the real append path.
          ...(kind === "action" ? { action: "load_probe", lifecycle: seq % 11 === 0 ? "failed" : "succeeded", mode: "test" } : {}),
          ...(kind === "lifecycle" ? { action: "load_message", correlation_id: `corr-load-${seq % 400}` } : {}),
          ...(kind === "gate" ? { action: "load_probe" } : {}),
          agent_type: ["atlas", "research", "strategy", "product", "finance"][seq % 5],
          attribution: "system",
          payload: { event: kind === "lifecycle" ? "message_state" : kind === "gate" ? "PreToolUse" : "load", n: seq,
            ...(kind === "gate" ? (seq % 17 === 0 ? { level: "gated", decision: "ask" } : { level: "auto", decision: "allow" }) : {}),
            // A realistic payload size matters: projection() JSON.parses every payload in the store, so a
            // fixture of empty payloads would measure the wrong thing. 300-500 bytes matches the median
            // payload in the Scenario A store.
            note: `synthetic load event ${seq} — not a business event, not agent reasoning; see phase49-performance.mjs`.padEnd(340, " .") },
        });
      }
    });
    written += n;
    if (onProgress && written % 10_000 < BATCH) onProgress(store.count());
  }
  return written;
}

// ---------------------------------------------------------------------------
// Dashboard latency against a real server process over a real socket. No import of server.js.
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function dashboardLatency(stateDir, sprintId, { label }) {
  const TOKEN = "p49perf" + "0".repeat(25);
  const PORT = await freePort();
  const base = `http://127.0.0.1:${PORT}`;
  const log = [];
  const srv = spawn(process.execPath, ["--no-warnings", path.join(PROJECT, "dashboard", "server.js")], {
    cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GENESIS_STATE_DIR: stateDir, GENESIS_COMPANY_DIR: path.join(WORK, "company"),
      GENESIS_GATES_FILE: path.join(WORK, "gates.json"), GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
  srv.stdout.on("data", (b) => log.push(String(b)));
  srv.stderr.on("data", (b) => log.push(String(b)));
  const H = { Authorization: `Bearer ${TOKEN}` };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let up = false;
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(base + "/api/sprints", { headers: H })).status === 200) { up = true; break; } } catch {}
    await sleep(100);
  }
  if (!up) { try { srv.kill("SIGTERM"); } catch {} return { label, available: false, why: "the dashboard never came up", server_log: log.join("").slice(-2000) }; }

  async function hit(p, runs = 7) {
    const ms = []; let status = null, bytes = null, rows = null;
    for (let i = 0; i < runs; i++) {
      const t = process.hrtime.bigint();
      let body = "";
      try { const r = await fetch(base + p, { headers: H }); status = r.status; body = await r.text(); }
      catch (e) { return { path: p, runs: i, error: String(e.message ?? e).slice(0, 160) }; }
      ms.push(Number(process.hrtime.bigint() - t) / 1e6);
      bytes = Buffer.byteLength(body);
      if (rows === null) {
        try {
          const j = JSON.parse(body);
          // Each read model names its own collection; count whichever one this route returned so the number
          // next to a latency is the number of rows that latency paid for.
          for (const k of ["events", "threads", "artifacts", "entries", "items", "agents", "sprints"]) {
            if (Array.isArray(j[k])) { rows = j[k].length; break; }
          }
          if (rows === null && Array.isArray(j)) rows = j.length;
        } catch { rows = null; }
      }
    }
    const s = [...ms].sort((a, b) => a - b);
    return { path: p, status, runs, median_ms: +s[Math.floor(runs / 2)].toFixed(2), min_ms: +s[0].toFixed(2), max_ms: +s[runs - 1].toFixed(2), response_bytes: bytes, rows_returned: rows };
  }

  // The route list is the one dashboard/server.js actually serves (/state, /events, and the /api/* read
  // models at line 320+). An earlier draft of this harness asked for /api/events, /api/messages and
  // /api/agents, which do not exist; they returned 404 in 0.4 ms and would have been reported as four
  // reassuringly fast endpoints. INSTRUMENT CORRECTION, recorded rather than quietly fixed.
  const sq = sprintId ? `?sprint=${encodeURIComponent(sprintId)}` : "";
  const amp = sq ? "&" : "?";
  const routes = [
    await hit("/api/sprints"),
    await hit("/api/overview" + sq),
    await hit("/api/attention" + sq),
    await hit("/api/directory" + sq),
    await hit("/api/threads" + sq + amp + "limit=25"),
    await hit("/api/timeline" + sq + amp + "limit=100"),
    await hit("/api/artifacts" + sq + amp + "limit=50"),
    await hit("/state"),
    await hit("/events?limit=2000"),
    await hit("/events?limit=5000"),
    // §6's instrument correction 3 left this open: num() CLAMPS an out-of-range integer rather than
    // refusing it, and the security run's fixture store was too small for the clamp to have a visible
    // numeric effect. A store with more events than the cap can show it: limit=1e9 must return no more
    // rows than limit=5000 does. If rows_returned here exceeds the 5000 cap, the clamp does not hold.
    await hit("/events?limit=1e9"),
    await hit("/events?limit=-1"),
  ];
  try { srv.kill("SIGTERM"); } catch {}
  // The clamp verdict, stated as a measurement rather than left for a reader to infer from two rows.
  const rowsAt = (p) => routes.find((r) => r.path === p)?.rows_returned ?? null;
  const at1e9 = rowsAt("/events?limit=1e9");
  const limit_clamp = {
    endpoint: "/events", cap_in_code: 5000, code_site: "dashboard/server.js:285 num(url,'limit',2000,5000)",
    rows_at_limit_5000: rowsAt("/events?limit=5000"), rows_at_limit_1e9: at1e9,
    store_events: null, // filled by the caller, which knows the store size
    holds: at1e9 === null ? null : at1e9 <= 5000,
    negative_limit_status: routes.find((r) => r.path === "/events?limit=-1")?.status ?? null,
  };
  return { label, available: true, port: PORT, routes, limit_clamp, server_log_tail: log.join("").slice(-600) || null };
}

// ---------------------------------------------------------------------------
const report = {
  tool: "phase49-performance.mjs", phase: "4.9", section: "§9 operational reliability",
  generated_at: new Date().toISOString(),
  what_this_is: "Measured timings and sizes. Two stores: Scenario A's real store (label measured-real) and a "
    + "synthetic load fixture grown through the real append path (label measured-fixture). The fixture is not "
    + "evidence of agent behaviour. No number here is estimated; anything that could not be measured is "
    + "recorded as not-available with the reason.",
  host: { platform: process.platform, arch: process.arch, node: process.version, cpus: (await import("node:os")).cpus().length,
    total_mem_gb: +((await import("node:os")).totalmem() / 1073741824).toFixed(1) },
  real_store: null, load_fixture: { sizes: SIZES, steps: [] }, notes: [],
};

// ---- 1. the real store ----------------------------------------------------
if (REAL_STATE && fs.existsSync(path.join(REAL_STATE, "genesis.db"))) {
  const store = openStore(path.join(REAL_STATE, "genesis.db"), { readonly: true });
  const sprintId = store.getMeta("current_sprint");
  const before = rss();
  const ops = storeOps(store, sprintId);
  report.real_store = {
    label: "measured-real", state_dir: REAL_STATE, sprint_id: sprintId,
    events: store.count(), db_bytes: dbBytes(REAL_STATE),
    bytes_per_event: +(dbBytes(REAL_STATE) / Math.max(1, store.count())).toFixed(1),
    rss_before: before, rss_after: rss(), ops,
  };
  store.close();
  console.log(`real store: ${report.real_store.events} events, ${(report.real_store.db_bytes / 1048576).toFixed(2)} MB`);
  for (const o of ops) console.log(`  ${o.median_ms.toFixed(1).padStart(8)} ms  ${o.label}`);
} else {
  report.real_store = { label: "not-available", why: "GENESIS_P49_REAL_STATE was not set to a directory containing genesis.db" };
}

// ---- 2. the load fixture --------------------------------------------------
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(path.join(WORK, "company"), { recursive: true });
const LOAD_STATE = path.join(WORK, "state");
fs.mkdirSync(LOAD_STATE, { recursive: true });
const LOAD_SPRINT = "sprint-p49-load-fixture";
const loadStore = openStore(path.join(LOAD_STATE, "genesis.db"));
if (!loadStore.getMeta("current_sprint")) loadStore.setMeta("current_sprint", LOAD_SPRINT);

for (const target of SIZES) {
  const t0 = process.hrtime.bigint();
  const written = growFixture(loadStore, LOAD_SPRINT, target, (n) => process.stdout.write(`\r  growing: ${n}   `));
  const growMs = Number(process.hrtime.bigint() - t0) / 1e6;
  process.stdout.write(`\r  grown to ${loadStore.count()} (+${written} in ${(growMs / 1000).toFixed(1)}s)          \n`);
  const ops = storeOps(loadStore, LOAD_SPRINT);
  const step = {
    label: "measured-fixture", target, events: loadStore.count(),
    appended_this_step: written, append_ms_total: +growMs.toFixed(0),
    append_ms_per_event: written ? +(growMs / written).toFixed(3) : null,
    db_bytes: dbBytes(LOAD_STATE), bytes_per_event: +(dbBytes(LOAD_STATE) / Math.max(1, loadStore.count())).toFixed(1),
    rss: rss(), ops,
  };
  report.load_fixture.steps.push(step);
  for (const o of ops) console.log(`  ${String(o.median_ms).padStart(9)} ms  ${o.label.slice(0, 92)}`);
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
}
loadStore.close();

// ---- 3. dashboard latency, both stores ------------------------------------
report.dashboard = { load_fixture: await dashboardLatency(LOAD_STATE, LOAD_SPRINT, { label: "measured-fixture" }) };
if (report.dashboard.load_fixture.limit_clamp) {
  report.dashboard.load_fixture.limit_clamp.store_events = report.load_fixture.steps.at(-1)?.events ?? null;
  // The clamp can only be demonstrated by a store that HAS more events than the cap. Say so when it does not.
  if ((report.dashboard.load_fixture.limit_clamp.store_events ?? 0) <= 5000)
    report.dashboard.load_fixture.limit_clamp.note = "the store holds fewer events than the cap, so the row counts "
      + "cannot distinguish a clamp from an exhausted store; run a size above 5000 to demonstrate it";
}
if (REAL_STATE && fs.existsSync(path.join(REAL_STATE, "genesis.db"))) {
  const s = openStore(path.join(REAL_STATE, "genesis.db"), { readonly: true });
  const sid = s.getMeta("current_sprint"); const n = s.count(); s.close();
  report.dashboard.real_store = await dashboardLatency(REAL_STATE, sid, { label: "measured-real" });
  if (report.dashboard.real_store.limit_clamp) report.dashboard.real_store.limit_clamp.store_events = n;
}

// ---- 4. what could not be measured ---------------------------------------
// §9 asks for ten things. Four of them cannot be measured honestly from this repository as it stands, and
// saying so is the requirement — "clearly distinguish: Measured / Estimated / Not available. Do not invent
// model costs or token consumption."
report.not_available = [
  { item: "per-agent / per-invocation token consumption",
    why: "The runtime reports usage per result message for the whole session, not per subagent. Nothing in the "
       + "store records subagent_tokens — that capture is roadmap row 4.9 (Cost accounting), which remains todo. "
       + "A per-agent figure would have to be apportioned, and an apportioned number is not a measurement." },
  { item: "per-agent model cost",
    why: "Same reason. The only honest cost figure is the session total the runtime itself reported." },
  { item: "steady-state memory of a long-lived coordinator session",
    why: "Each demonstration session is a short-lived child process; RSS here is this measuring process, not a "
       + "coordinator that has been up for hours. No long-running deployment was exercised." },
  { item: "dashboard latency under concurrent founder load",
    why: "Every request here is sequential. No concurrency test was run, so nothing is claimed about it." },
];

fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
console.log(`\nwrote ${OUT}`);
console.log("dashboard, load fixture:");
for (const r of report.dashboard.load_fixture.routes ?? []) console.log(`  ${String(r.median_ms ?? r.error).padStart(9)} ms  ${r.path}  rows=${r.rows_returned ?? "-"} bytes=${r.response_bytes ?? "-"}`);
