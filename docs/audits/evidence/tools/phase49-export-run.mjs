// Exports a Phase 4.9 runtime-demonstration evidence file from a demo store, through the SAME HTTP read models
// the browser is served, plus the raw store-wide /events feed for the record kinds Mission Control does not
// surface (research, evaluations, critiques, decisions).
//
//   node docs/audits/evidence/tools/phase49-export-run.mjs <demoDir> <outFile> [--scenario a|b|c]
//
// READ-ONLY against the store: the server it starts serves GET only and this script appends nothing. Going
// through HTTP rather than re-deriving from mcp/missioncontrol.js means the recorded bytes are the bytes the
// UI received, so a claim in the report can be checked field by field against this file.
//
// Two deliberate choices:
//
//  * Every read model is fetched PER SPRINT, explicitly. The server's default scope is the newest sprint, not
//    the whole store (§6 observation), and an export that left the scope off would silently describe one
//    sprint while appearing to describe the run.
//  * Nothing here decides whether the demonstration "succeeded". It answers mechanical questions — does this
//    file exist, who authored this revision, is this escalation settled, is this claim sourced — and records
//    `false` as `false`. The judgement is the report's, made from these numbers in the open.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const flag = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const DIR = argv[0] ? path.resolve(argv[0]) : null;
if (!DIR || !argv[1]) { console.error("usage: node phase49-export-run.mjs <demoDir> <outFile> [--scenario a|b|c]"); process.exit(2); }
const OUT = path.resolve(argv[1]);
const SCENARIO = flag("scenario", "a");
const STATE = [path.join(DIR, "state"), path.join(DIR, ".genesis")].find((d) => fs.existsSync(path.join(d, "genesis.db")));
const COMPANY = path.join(DIR, "company");
if (!STATE) { console.error(`no genesis.db under ${DIR}/state or ${DIR}/.genesis`); process.exit(2); }

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const PORT = await freePort();
const TOKEN = randomBytes(24).toString("hex"); // this process only; never written to the export
const child = spawn(process.execPath, ["--no-warnings", "dashboard/server.js"], { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
const serverLog = [];
for (const s of [child.stdout, child.stderr]) s.on("data", (d) => serverLog.push(String(d)));
const base = `http://127.0.0.1:${PORT}`;
const GET = async (p) => {
  const r = await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return { path: p, status: r.status, body: await r.json().catch(() => null) };
};
const ok = async (p) => (await GET(p)).body;
for (let i = 0; i < 120; i++) {
  try { if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

// ---------------------------------------------------------------------------
const sprints = await ok("/api/sprints");
const sprintIds = (sprints?.sprints ?? []).map((s) => s.sprint_id ?? s.id ?? s).filter(Boolean);
const q = (sprint) => `sprint=${encodeURIComponent(sprint)}`;

const perSprint = {};
for (const sp of sprintIds) {
  const threads = await ok(`/api/threads?${q(sp)}&limit=200&per_thread=200`);
  const artifacts = await ok(`/api/artifacts?${q(sp)}&limit=100`);
  const messages = [];
  for (const t of threads?.threads ?? []) for (const m of t.messages ?? []) messages.push((await GET(`/api/message?${q(sp)}&id=${encodeURIComponent(m.message_id)}`)).body);
  const artifactDetails = [];
  for (const a of artifacts?.artifacts ?? []) artifactDetails.push((await GET(`/api/artifact?${q(sp)}&id=${encodeURIComponent(a.artifact_id)}`)).body);
  perSprint[sp] = {
    overview: await ok(`/api/overview?${q(sp)}`),
    directory: await ok(`/api/directory?${q(sp)}`),
    attention: await ok(`/api/attention?${q(sp)}`),
    timeline: await ok(`/api/timeline?${q(sp)}&limit=2000`),
    threads, messages, artifacts, artifact_details: artifactDetails,
  };
}

// The raw store-wide feed. Research findings, evaluations, critiques and decisions are recorded as events but
// have no Mission Control read model, so the export carries them from here rather than re-deriving them.
const rawEvents = [];
let since = 0;
for (let page = 0; page < 40; page++) {
  const b = await ok(`/events?since=${since}&limit=2000`);
  const got = b?.events ?? [];
  rawEvents.push(...got);
  if (got.length < 2000) break;
  since = b.last_seq;
}
const byKind = {};
for (const e of rawEvents) {
  const k = `${e.kind}${e.action ? `/${e.action}` : ""}`;
  byKind[k] = (byKind[k] ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// The company/ directory as it stands, hashed. This is what "inspectable deliverables" means in §2: a founder
// can open the file and a reviewer can confirm these are the bytes the export described.
const walk = (dir, rel = "") => {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, e), r = rel ? `${rel}/${e}` : e;
    const st = fs.statSync(abs);
    if (st.isDirectory()) { out.push(...walk(abs, r)); continue; }
    const buf = fs.readFileSync(abs);
    out.push({ path: r, bytes: st.size, sha256: createHash("sha256").update(buf).digest("hex"),
      lines: buf.toString("utf8").split("\n").length, mtime: st.mtime.toISOString() });
  }
  return out;
};
const files = walk(COMPANY);

// Driver-side records. costs.json is the only MEASURED cost in this milestone: the runtime's own
// total_cost_usd and usage per turn, captured verbatim and never recomputed.
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, p), "utf8")); } catch { return null; } };
const readText = (p) => { try { return fs.readFileSync(path.join(DIR, p), "utf8"); } catch { return null; } };
// One cost file per headless session. They are kept apart because total_cost_usd is cumulative WITHIN a
// session: concatenating two sessions and taking the last value would silently drop the first session's spend.
// INSTRUMENT CORRECTION #14, kept in the source rather than quietly fixed. This exporter was written for
// Scenario A and hardcoded two cost files, `costs.json` and `costs-r.json`, from an earlier naming
// convention, while reading `hooks.jsonl`, `turns.json`, `capture.json` and `driver.log` unsuffixed. Scenario
// B's driver wrote a `-b` family. The first Scenario B export therefore reported Scenario A's measured cost
// ($19.414872) as the whole figure and Scenario A's hook and turn records as if they were Scenario B's — a
// silent undercount of a number §9 reports as MEASURED, which is exactly the kind of figure that must not be
// guessed. Driver-side record families are now DISCOVERED from the directory and reported per session.
// They are never merged into one total: `total_cost_usd` is cumulative WITHIN a session, so the milestone
// total is the sum of each session's FINAL value and nothing else.
const SESSIONS = [...new Set(fs.readdirSync(DIR)
  .map((f) => /^costs(-[A-Za-z0-9]+)?\.json$/.exec(f))
  .filter(Boolean).map((m) => m[1] ?? ""))].sort();
const costFiles = SESSIONS.map((sfx) => [`costs${sfx}.json`, readJson(`costs${sfx}.json`)])
  .filter(([, v]) => Array.isArray(v) && v.length);
const costs = costFiles.flatMap(([file, rows]) => rows.map((r) => ({ cost_file: file, ...r })));
// Hook payloads: every session's file, with a per-session count so a total can never stand in for one run.
const hookFiles = SESSIONS.map((sfx) => [`hooks${sfx}.jsonl`, readText(`hooks${sfx}.jsonl`) ?? ""])
  .filter(([, v]) => v.trim());
const hooksBySession = {};
const hooks = hookFiles.flatMap(([file, body]) => {
  const rows = body.split("\n").filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  hooksBySession[file] = rows.length;
  return rows;
});
const hookSummary = {};
for (const h of hooks) {
  const k = `${h.hook_event_name ?? "?"}${h.tool_name ? ` ${h.tool_name}` : ""}`;
  hookSummary[k] = (hookSummary[k] ?? 0) + 1;
}
// INSTRUMENT CORRECTION #15, found by the independent organizational-behaviour reviewer (Step 8), not by me.
// Correction #14 made the cost, hook, turn and capture families per-session but left `stream.jsonl` hardcoded
// and unsuffixed — so `subagents_launched`, `F-SUBAGENTS` and every web-call fact in the Scenario B export were
// byte-identical to Scenario A's and described session 1 only. The reviewer proved it from the data rather than
// the code: Scenario B's launch list omits the `decision` agent although `record_decision` succeeded in B under
// agent_type "decision", agent_id a33d38003e24e9cba. Anyone reading B's launch list as B's agents undercounts.
// Streams are now discovered per session on the same suffix convention, each launch and web call is tagged with
// the session that produced it, and the per-session breakdown travels with the fact.
const streamBySession = SESSIONS.map((sfx) => [`stream${sfx}.jsonl`, (readText(`stream${sfx}.jsonl`) ?? "")])
  .filter(([, body]) => body.trim())
  .map(([file, body]) => [file, body.split("\n").filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)]);
const stream = streamBySession.flatMap(([file, rows]) => rows.map((m) => ({ ...m, _stream_file: file })));
const subagentsLaunched = stream.filter((m) => m.type === "system" && m.subtype === "task_started")
  .map((m) => ({ stream_file: m._stream_file, task_id: m.task_id, subagent_type: m.subagent_type ?? null, description: String(m.description ?? "").slice(0, 160) }));
const launchesBySession = {};
for (const s of subagentsLaunched) launchesBySession[s.stream_file] = (launchesBySession[s.stream_file] ?? 0) + 1;
const webCalls = stream.flatMap((m) => m.type === "assistant"
  ? (m.message?.content ?? []).filter((c) => c.type === "tool_use" && /^Web(Search|Fetch)$/.test(c.name))
    .map((c) => ({ stream_file: m._stream_file, tool: c.name, input: JSON.stringify(c.input).slice(0, 300), by_subagent: Boolean(m.parent_tool_use_id) }))
  : []);
// A WebSearch that errored is as important as one that worked: §3 says an evidence gap must be marked, so the
// export records whether the environment could retrieve anything at all rather than leaving it to be inferred.
const webResults = stream.flatMap((m) => m.type === "user"
  ? (Array.isArray(m.message?.content) ? m.message.content : []).filter((c) => c.type === "tool_result")
    .map((c) => String(JSON.stringify(c.content)).slice(0, 400)) : []);
const webErrors = webResults.filter((t) => /did not return|no results|unable to|error|denied|not available|disabled/i.test(t) && /search|fetch|url|web/i.test(t));

// ---------------------------------------------------------------------------
// Mechanical facts, no verdicts. Each is a question with a yes/no and the ids to check it by.
const all = Object.values(perSprint);
const allMessages = all.flatMap((s) => s.messages).filter(Boolean);
const allArtifacts = all.flatMap((s) => s.artifact_details).filter(Boolean);
const allThreads = all.flatMap((s) => s.threads?.threads ?? []);
const sentByInstance = (m) => m?.sender?.kind === "instance" || Boolean(m?.sender?.instance_id);
const founderAuthored = allMessages.filter((m) => /founder|atlas/i.test(String(m?.sender?.address ?? "")));
// The store's `kind` column holds only five values — lifecycle, action, gate, feed, system. The LOGICAL event
// type lives in payload.event ("escalation_opened", "instance", "transport_denied", ...) and the tool name in
// `action`. The first version of this exporter filtered on kind === "escalation" / "instance" and reported 0
// escalations and 0 instances for a run that raised one escalation and recruited two specialist instances.
// That is corrected here: logical events are read from payload.event, tool invocations from `action`.
const logical = (e) => (e && e.payload && typeof e.payload.event === "string" ? e.payload.event : null);
const byLogical = (name) => rawEvents.filter((e) => logical(e) === name);
// An `action` row is written twice per call — lifecycle "attempted" then "succeeded" (or "failed"). Counting
// both double-counts every tool call, and counting a read tool alongside a write tool conflates recording a
// finding with listing the findings. So a recorded X is a SUCCEEDED call to the tool that records X, named
// exactly, and the failures are kept because §2 requires failures to stay visible.
const succeeded = (action) => rawEvents.filter((e) => e.action === action && e.lifecycle === "succeeded");
const failedActions = rawEvents.filter((e) => e.lifecycle === "failed")
  .map((e) => ({ seq: e.seq, action: e.action, error: e.payload?.error ?? null }));

const escalations = byLogical("escalation_opened");
const resolvedEscalations = byLogical("escalation_resolved");
const instanceEvents = rawEvents.filter((e) => e.action === "specialist_instance");
const researchEvents = succeeded("record_research");
const evalEvents = succeeded("record_evaluation");
const critiqueEvents = succeeded("record_critique");
const decisionEvents = succeeded("record_decision");
const revisionEvents = succeeded("record_revision");
const gateEvents = rawEvents.filter((e) => e.kind === "gate");

const fact = (id, question, answer, evidence) => ({ id, question, answer, evidence });
const facts = [
  fact("F-SPRINTS", "which sprints does the store contain?", sprintIds.length, sprintIds),
  fact("F-EVENTS", "how many events are in the store?", rawEvents.length, { kinds: byKind }),
  fact("F-SUBAGENTS", "which role agents were launched as real subagents?", subagentsLaunched.length,
    { types: [...new Set(subagentsLaunched.map((s) => s.subagent_type))], by_session_file: launchesBySession,
      caveat: "A launch record exists only in the stream of the session that launched it. An agent absent here may still have acted — compare against the agent_type column of the gate rows, which is written by the hook." }),
  fact("F-MESSAGES", "how many inter-agent messages are recorded, and how many senders?", allMessages.length,
    { distinct_senders: [...new Set(allMessages.map((m) => m?.sender?.address).filter(Boolean))] }),
  fact("F-MULTI-SENDER-THREADS", "how many threads carry messages from more than one sender?",
    allThreads.filter((t) => new Set((t.messages ?? []).map((m) => m.sender?.address)).size > 1).length, null),
  fact("F-RUNTIME-ATTRIBUTION", "how many messages carry a runtime agent id on the sender?",
    allMessages.filter((m) => m?.sender?.runtime_agent_id || m?.sender?.agent_id).length,
    { sample: allMessages.slice(0, 3).map((m) => ({ id: m?.message_id, sender: m?.sender })) }),
  fact("F-INSTANCE-SENDERS", "did a specialist instance send a message under its own identity?",
    allMessages.filter(sentByInstance).length,
    allMessages.filter(sentByInstance).map((m) => ({ message_id: m.message_id, sender: m.sender }))),
  fact("F-INSTANCES", "which specialist instances exist, and what state did each reach?",
    [...new Set(instanceEvents.map((e) => e.payload?.instance_id).filter(Boolean))].length,
    instanceEvents.map((e) => ({ seq: e.seq, event: logical(e), instance_id: e.payload?.instance_id ?? null,
      state: e.payload?.state ?? null, from: e.payload?.from ?? null,
      reason: String(e.payload?.reason ?? "").slice(0, 400) }))),
  fact("F-RESEARCH", "how many research findings were recorded?", researchEvents.length,
    researchEvents.map((e) => e.seq)),
  fact("F-EVALUATION", "how many evaluations were recorded?", evalEvents.length, evalEvents.map((e) => e.seq)),
  fact("F-CRITIQUE", "how many critiques were recorded?", critiqueEvents.length, critiqueEvents.map((e) => e.seq)),
  fact("F-DECISION", "how many decisions were recorded?", decisionEvents.length, decisionEvents.map((e) => e.seq)),
  fact("F-REVISIONS", "how many artifact revisions and acceptances were recorded?", revisionEvents.length,
    allArtifacts.map((a) => ({ artifact_id: a?.artifact_id, path: a?.path, revisions: (a?.revisions ?? []).length,
      authors: [...new Set((a?.revisions ?? []).map((r) => r.author ?? r.recorded_by))],
      acceptance: a?.acceptance ?? null }))),
  fact("F-ESCALATIONS", "how many escalations were raised, and how many settled?",
    { raised: escalations.length, settled: resolvedEscalations.length },
    [...escalations, ...resolvedEscalations].map((e) => ({ seq: e.seq, event: logical(e), payload: e.payload }))),
  // §5A and §5E both turn on refusals being recorded rather than silently swallowed, and §2 requires failures
  // to stay visible. A transport that refuses a delivery writes its whole check list, so the refusals are
  // exported verbatim instead of being summarised into a count.
  fact("F-TRANSPORT-REFUSALS", "did the transport refuse any delivery, and did it say why?",
    byLogical("transport_denied").length + byLogical("transport_escalated").length,
    [...byLogical("transport_denied"), ...byLogical("transport_escalated")]
      .map((e) => ({ seq: e.seq, event: logical(e), message_id: e.payload?.message_id ?? null,
        reason: e.payload?.reason ?? null, checks: e.payload?.checks ?? null }))),
  fact("F-FAILED-ACTIONS", "which agent actions did the system refuse, and with what reason?",
    failedActions.length, failedActions),
  fact("F-GATES", "did any founder approval gate fire?", gateEvents.length,
    gateEvents.map((e) => ({ seq: e.seq, action: e.action, payload: e.event ?? e.payload ?? null }))),
  fact("F-FILES", "which deliverable files exist on disk?", files.length, files),
  fact("F-WEB", "could the environment retrieve external sources?",
    { web_tool_calls: webCalls.length, results_that_look_like_a_failure: webErrors.length },
    { calls: webCalls.slice(0, 40), failure_samples: webErrors.slice(0, 10) }),
  // total_cost_usd on a result message is SESSION-CUMULATIVE, not per-result: it climbs 3.61 -> 5.13 -> 5.48
  // across the result messages of a single turn. The first version of this exporter summed the column and
  // reported $245.91 for a run that cost $19.41 — a 12.7x overstatement of a MEASURED figure, which is exactly
  // the kind of number §9 forbids inventing. The figure below is the LAST cumulative value per session, and the
  // per-result deltas are kept so the arithmetic can be checked.
  fact("F-COST", "what did the runtime itself report this run cost?",
    costs.length ? {
      result_messages: costs.length,
      per_session_final_usd: costFiles.map(([file, rows]) => ({ cost_file: file,
        result_messages: rows.length, final_cumulative_usd: rows[rows.length - 1]?.total_cost_usd ?? null })),
      total_measured_usd: Number(costFiles
        .reduce((a, [, rows]) => a + (rows[rows.length - 1]?.total_cost_usd ?? 0), 0).toFixed(6)),
      note: "total_cost_usd is cumulative within a session. The total is the sum of each session's FINAL value, not a sum of the column.",
    } : null,
    costs.map((c, i) => ({ ...c, delta_usd: (i === 0 || costs[i - 1].cost_file !== c.cost_file)
      ? c.total_cost_usd
      : Number(((c.total_cost_usd ?? 0) - (costs[i - 1].total_cost_usd ?? 0)).toFixed(6)) }))),
  fact("F-HOOKS", "which hook events fired, and how many times?", hooks.length,
    { by_event: hookSummary, by_session_file: hooksBySession }),
];

// The eight §3 deliverables, by name. Existence only — whether a file's CONTENT is honest is a judgement the
// report makes by reading it, not something a script can assert.
const REQUIRED = [
  ["opportunity assessment", "opportunity.md"], ["evidence register", "evidence.md"], ["MVP spec", "mvp.md"],
  ["pricing and cost assumptions", "economics.md"], ["risk register", "risks.md"], ["go/no-go", "decision.md"],
  ["unresolved questions", "open-questions.md"], ["founder executive summary", "executive-summary.md"],
];
const deliverables = REQUIRED.map(([what, name]) => {
  const f = files.find((x) => x.path === name || x.path.endsWith(`/${name}`));
  const art = allArtifacts.find((a) => String(a?.path ?? "").endsWith(name));
  return { required: what, expected_path: `company/${name}`, exists: Boolean(f), bytes: f?.bytes ?? null,
    sha256: f?.sha256 ?? null, registered_as_artifact: Boolean(art), artifact_id: art?.artifact_id ?? null,
    revisions: (art?.revisions ?? []).length || null,
    revision_authors: art ? [...new Set((art.revisions ?? []).map((r) => r.author ?? r.recorded_by))] : null,
    acceptance: art?.acceptance ?? null };
});

const out = {
  tool: "phase49-export-run.mjs", phase: "4.9", scenario: SCENARIO, generated_at: new Date().toISOString(),
  evidence_label: "runtime - real headless Claude Code session, real hooks, real MCP server, isolated store and company directory",
  what_this_is: "Every /api read model of the demonstration store, fetched per sprint through a real dashboard/server.js process, plus the raw store-wide /events feed, the company/ files with their hashes, the subagents the runtime actually launched, the hook payloads the project's own hooks saw, and the runtime's own per-turn cost. Nothing in the store was written by the exporter or by the driver: every event was written by an agent inside its own runtime.",
  run: { dir: DIR, state_dir: STATE, company_dir: COMPANY,
    // One entry per headless session found in the directory, keyed by the suffix its driver used. Nothing is
    // summed across sessions here: each session's own records stay attributable to it.
    sessions: SESSIONS.map((sfx) => ({
      suffix: sfx || "(none)",
      session_id: (readText(`session_id${sfx}`) ?? "").trim() || null,
      turns: readJson(`turns${sfx}.json`),
      capture: readJson(`capture${sfx}.json`),
      driver_log_lines: (readText(`driver${sfx}.log`) ?? "").split("\n").filter(Boolean).length,
      hook_rows: hooksBySession[`hooks${sfx}.jsonl`] ?? 0,
      cost_rows: (readJson(`costs${sfx}.json`) ?? []).length,
      final_cumulative_usd: (() => { const r = readJson(`costs${sfx}.json`) ?? []; return r.length ? r[r.length - 1].total_cost_usd ?? null : null; })(),
    })),
    stderr: (readText("stderr.log") ?? "").slice(0, 4000) || null,
    registry_before: (readText("registry-before.txt") ?? "").split("\n").filter(Boolean).length,
    registry_after: (readText("registry-after.txt") ?? "").split("\n").filter(Boolean).length },
  facts, deliverables: SCENARIO === "a" ? deliverables : undefined,
  subagents_launched: subagentsLaunched, costs,
  files, sprints, read_models: perSprint, raw_events: rawEvents,
  server_log: serverLog.join("").slice(0, 4000),
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
console.log(`sprints ${sprintIds.length} · events ${rawEvents.length} · messages ${allMessages.length} · artifacts ${allArtifacts.length} · files ${files.length}`);
for (const f of facts) console.log(`  ${f.id.padEnd(22)} ${JSON.stringify(f.answer)}`);
if (SCENARIO === "a") { console.log("  deliverables:"); for (const d of deliverables) console.log(`    ${d.exists ? "yes" : "NO "} ${d.expected_path.padEnd(32)} artifact=${d.registered_as_artifact} rev=${d.revisions ?? "-"}`); }
console.log(`wrote ${OUT}`);
child.kill("SIGTERM");
setTimeout(() => process.exit(0), 300);
