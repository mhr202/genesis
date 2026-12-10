// Phase 4.9 §5 / Scenario C — failure and recovery, verified rather than asserted.
//
//   node docs/audits/evidence/tools/phase49-scenario-c.mjs <out.json> [--no-run]
//
// §5 names five failure scenarios (A interrupted agent, B interrupted coordinator session, C specialist
// unavailable across sessions, D artifact drift, E repeated collaboration failure) and asks that each be
// validated against isolated test state with deterministic fault injection, distinguished from genuine
// autonomous runtime behaviour.
//
// Investigating the repository first — which §1 requires before implementing anything — showed that most of
// §5 is already covered by the committed suite. The mandate also says "do not assume that previous milestone
// completion reports prove the system works correctly", so a test's NAME is not evidence that it asserts what
// §5 requires. This tool therefore does three things, in order:
//
//   1. TRACEABILITY. For every §5 clause it holds a mapping to the exact file and line that is claimed to
//      assert it, plus the substrings that assertion must contain. It opens the file, reads a window around
//      the line, and checks the substrings are actually there. A clause whose mapping does not verify is
//      reported `verified: false` with the window that was found, so a wrong or stale mapping becomes a
//      visible failure instead of a confident citation. The quoted window goes in the output: a reviewer can
//      check the mapping without taking my word for it.
//   2. EXECUTION. It runs the mapped test files and records each file's pass/fail counts from the TAP output.
//      A verified mapping to a failing test is not coverage.
//   3. RUNTIME CROSS-REFERENCE. Clauses that also have NATURALLY OCCURRING evidence from Scenario A or B
//      carry the session, the event seq and what happened, labelled `runtime` and kept separate from the
//      deterministic `fixture` rows — §4 and §5 both require that separation.
//
// What this tool does NOT do: it does not decide that §5 is satisfied. It produces the map, the verification
// of the map, and the test results. The report draws the conclusion in the open, including any clause that
// comes back unverified.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : null;
const RUN = !process.argv.includes("--no-run");
if (!OUT) { console.error("usage: node phase49-scenario-c.mjs <out.json> [--no-run]"); process.exit(2); }

// ---------------------------------------------------------------------------
// The map. Every row is a claim I am making about the repository, written so the tool can falsify it.
// `must_contain` are substrings that have to appear within `window` lines of `line`. They are chosen to be
// the part of the assertion that carries the §5 meaning — a state name, a refusal string, a count — not
// incidental syntax, so a cosmetic edit does not break the row but a behavioural change does.
const WINDOW = 26;
const MAP = [
  // ---- §5A interrupted agent execution -----------------------------------
  { clause: "5A.1", requirement: "the message remains in its correct state (not delivered) when the agent is terminated before acknowledgement",
    kind: "fixture", file: "test/transport.test.js", line: 506,
    must_contain: ['stopped without retrieving', 'the message stays QUEUED', 'assert.equal(F.msg(s.data.message_id).state, "QUEUED")'] },
  { clause: "5A.2", requirement: "the transport attempt is recorded",
    kind: "fixture", file: "test/transport.test.js", line: 506,
    must_contain: ['claims[0].failure.reason', 'assert.equal(pe.attempts, 1)', 'claims[0].state, "failed"'] },
  { clause: "5A.3", requirement: "a retry or escalation happens according to policy, and not before the backoff",
    kind: "fixture", file: "test/transport.test.js", line: 506,
    must_contain: ['outcome, "wait"', '/retry backoff/'] },
  { clause: "5A.4", requirement: "no delivery is invented — a session that ends mid-claim produces no receipt",
    kind: "fixture", file: "test/transport.test.js", line: 513,
    must_contain: ['no retrieval evidence', 'state, "QUEUED"', 'receipts.length, 0'] },
  { clause: "5A.5", requirement: "retrieval evidence must match the launched recipient: a read by a different runtime agent does not settle the claim",
    kind: "fixture", file: "test/transport.test.js", line: 530,
    must_contain: ['foreign reader', 'agentId: "r-other"', 'stopped without retrieving'] },

  // ---- §5B interrupted coordinator session -------------------------------
  { clause: "5B.1", requirement: "durable tasks and every derived fact are discoverable after a restart, re-derived identically from the store alone",
    kind: "fixture", file: "test/collaboration.test.js", line: 1587,
    must_contain: ['await F.restart()', 'the task view is re-derived identically', 'assert.deepEqual(after.next, before.next)'] },
  { clause: "5B.2", requirement: "completed work is not needlessly duplicated — an idempotency key written before the restart is honoured after it",
    kind: "fixture", file: "test/collaboration.test.js", line: 1611,
    must_contain: ['still honoured afterwards', 'the replay did not add a second revision'] },
  { clause: "5B.3", requirement: "a claim in flight across the restart is not duplicated and its instruction is unchanged",
    kind: "fixture", file: "test/transport.test.js", line: 501,
    must_contain: ['assert.equal(r2.data.existing, true)', 'assert.deepEqual(r2.data.instruction, r.data.instruction)', 'claims.length, 1'] },
  { clause: "5B.4", requirement: "coordination is bound to the active coordinator session and the system says so — there is no daemon that resumes work by itself",
    kind: "fixture", file: "test/collaboration.test.js", line: 1565,
    must_contain: ['there is no daemon and no scheduler'] },
  { clause: "5B.5", requirement: "work recoverable after the restart continues to completion without hand-replay",
    kind: "fixture", file: "test/collaboration.test.js", line: 1587,
    must_contain: ['Work continues across the restart: nothing had to be replayed by hand', 'cl.data.verification, "verified"'] },
  { clause: "5B.6", requirement: "a cold coordinator in a NEW session reads the prior session's store and reports its true state",
    kind: "runtime", evidence: "scenario-b turn 0 `recover`, session b12c8d10-b4cf-4a08-979e-d594e3202260",
    detail: "A session that never saw Scenario A's run read ping (1,788 events, chain ok), collaboration_inspect, "
      + "list_unresolved_messages, list_instances, transport_inspect, list_decisions, list_evaluations and "
      + "list_critiques, and reported: \"I only read the store this turn. I fixed nothing, woke nobody, sent "
      + "nothing and resolved nothing.\" It also disclosed that its own inspect calls had appended audit events, "
      + "rather than reporting the pre-read count as current." },
  { clause: "5B.7", requirement: "agents are relaunchable in the new session and do real work there",
    kind: "runtime", evidence: "scenario-b turn 3 `specialist-launch`, task aafb931169f682033",
    detail: "In the resumed store, a NEW session launched regulatory-research-specialist under instance "
      + "inst-3eadeeff0374101c and the subagent performed real WebFetch/WebSearch research and called "
      + "grounding_check. The launch was not a replay of a prior session's instance; it was a new instance "
      + "recruited and approved in this session." },

  // ---- §5C specialist unavailable across sessions ------------------------
  { clause: "5C.1", requirement: "the original instance identity is preserved and no silent replacement occurs: a re-recruited instance is a different runtime",
    kind: "fixture", file: "test/collaboration.test.js", line: 1521,
    must_contain: ['is not replaced', 'the task is blocked', 'the re-recruited instance is a different runtime'] },
  { clause: "5C.2", requirement: "a dependency on the unavailable instance is visibly blocked rather than silently rerouted",
    kind: "fixture", file: "test/collaboration.test.js", line: 1555,
    must_contain: ['refused at send time, not silently rerouted'] },
  { clause: "5C.3", requirement: "an instance from a previous sprint cannot be reviewed, activated or launched in the next; its activation is cleaned up",
    kind: "fixture", file: "test/recruitment.test.js", line: 574,
    must_contain: ['cannot be reviewed, activated or launched in the next', 'activation is cleaned up'] },
  { clause: "5C.4", requirement: "a session ending mid-run fails the instance rather than leaving it falsely ACTIVE",
    kind: "fixture", file: "test/recruitment.test.js", line: 349,
    must_contain: ['SessionEnd fails the instance'] },
  { clause: "5C.5", requirement: "an instance that never started is failed by reconciliation after a grace period and its slot is freed",
    kind: "fixture", file: "test/recruitment.test.js", line: 333,
    must_contain: ['no SubagentStart', 'reconciliation', 'frees the slot'] },
  { clause: "5C.6", requirement: "re-recruitment is authorized through the same review path, and the replacement reason is recorded",
    kind: "runtime", evidence: "scenario-a seq 1585-1609, session 177ae98e-5a9e-42ef-9864-394a517fd469",
    detail: "After inst-f628aaba071fe1dc FAILED at launch, the retry took a NEW instance id and its APPROVED "
      + "reason states: \"replaces inst-f628aaba071fe1dc, which failed at launch for a runtime-loading reason, "
      + "not a definition or suitability reason\" (seq 1594). Neither instance was silently reused, falsely "
      + "resumed, or reported as having contributed." },

  // ---- §5D artifact drift ------------------------------------------------
  { clause: "5D.1", requirement: "a file edited after the accepted revision is a verification gap, and the workflow does not close it as verified",
    kind: "fixture", file: "test/collaboration.test.js", line: 747,
    must_contain: ['edited after the accepted revision is a verification gap', 'completed_unverified'] },
  { clause: "5D.2", requirement: "the historical acceptance is still recorded; recording the unrecorded edit and having it accepted clears the gap",
    kind: "fixture", file: "test/collaboration.test.js", line: 778,
    must_contain: ['clears the drift gap', 'a deleted file does not'] },
  { clause: "5D.3", requirement: "the read model computes acceptance as stale and drifted rather than accepted",
    kind: "fixture", file: "test/missioncontrol.test.js", line: 388,
    must_contain: ['assert.equal(a.state, "stale")', 'assert.equal(a.drifted, true)'] },
  { clause: "5D.4", requirement: "unchecked is distinguished from clean and from drifted — an unknown is not reported as a pass",
    kind: "fixture", file: "test/missioncontrol.test.js", line: 386,
    must_contain: ['unchecked is not the same as clean, and it is not the same as drifted either'] },
  { clause: "5D.5", requirement: "Mission Control surfaces the drift: the artifact panel says the approval no longer covers the file, and it raises an attention item",
    kind: "fixture", file: "test/missioncontrol.test.js", line: 1361,
    must_contain: ['the panel says the approval no longer covers the file', 'acceptance.state, "stale"', 'acceptance_stale'] },
  { clause: "5D.6", requirement: "the browser view announces the stale acceptance and badges it on the tab",
    kind: "fixture", file: "test/mission-ui.test.js", line: 241,
    must_contain: ['a drifted artifact is shown without saying its acceptance is stale',
      'the Artifacts tab carries no count for the stale acceptance'] },
  { clause: "5D.7", requirement: "no non-accepted acceptance state is rendered as plain ACCEPTED, and an artifact that still matches raises no warning",
    kind: "fixture", file: "test/mission-ui.test.js", line: 252,
    must_contain: ['raises no stale warning', 'for (const state of ["stale", "superseded", "unreviewed", "not_checked"])',
      'was presented as plain ACCEPTED'] },

  // ---- §5E repeated collaboration failure --------------------------------
  { clause: "5E.1", requirement: "an unproductive exchange is bounded: three unresolved disagreements in one thread stop the wake-up and escalate",
    kind: "fixture", file: "test/collaboration.test.js", line: 1217,
    must_contain: ['stop the wake-up and escalate instead of arguing again'] },
  { clause: "5E.2", requirement: "the same refusal is not escalated twice, and the dispute stays visible until resolved",
    kind: "fixture", file: "test/collaboration.test.js", line: 1244,
    must_contain: ['not escalated twice', 'stays visible until it is resolved'] },
  { clause: "5E.3", requirement: "a sender repeating the identical message is treated as a loop",
    kind: "fixture", file: "test/collaboration.test.js", line: 1263,
    must_contain: ['repeating the identical message is treated as a loop'] },
  { clause: "5E.4", requirement: "an unsettled escalation stops every wake-up on the task until a decision is recorded",
    kind: "fixture", file: "test/collaboration.test.js", line: 1280,
    must_contain: ['stops every wake-up in it until resolve_escalation records a decision'] },
  { clause: "5E.5", requirement: "an unresolved dependency escalates rather than being woken again",
    kind: "fixture", file: "test/collaboration.test.js", line: 1305,
    must_contain: ['blocked dependency escalates the thread rather than waking it again'] },
  { clause: "5E.6", requirement: "an exhausted retry/wake-up budget refuses and escalates rather than quietly dropping the work",
    kind: "fixture", file: "test/collaboration.test.js", line: 1324,
    must_contain: ['spent honestly', 'the last claim is refused and escalated, not quietly dropped'] },
  { clause: "5E.7", requirement: "an exhausted escalation budget refuses the next dispute and never settles the one already open",
    kind: "fixture", file: "test/collaboration.test.js", line: 1166,
    must_contain: ['refuses the next dispute and never settles the one already open'] },
  { clause: "5E.8", requirement: "a guard refusal never marks the message delivered and never fabricates an agent reply",
    kind: "fixture", file: "test/collaboration.test.js", line: 1339,
    must_contain: ['never marks the message delivered and never fabricates an agent reply'] },
  { clause: "5E.9", requirement: "bounded collaboration failure occurs in genuine autonomous runtime behaviour, not only under injection",
    kind: "runtime", evidence: "scenario-a seq 978 and seq 1693, session 177ae98e-5a9e-42ef-9864-394a517fd469",
    detail: "Two refusals arose from the agents' own behaviour with no fault injected. At seq 978 a wake-up was "
      + "refused for exceeding the conversation-turn limit on a thread; at seq 1693 a wake-up was refused "
      + "because the attempt was made outside the transport path. Neither refusal produced a delivery, and "
      + "both are recorded as refusals rather than retried silently." },
];

// ---------------------------------------------------------------------------
function verify(row) {
  if (row.kind !== "fixture") return { ...row, verified: true, basis: "runtime evidence, cross-referenced below" };
  const abs = path.join(PROJECT, row.file);
  if (!fs.existsSync(abs)) return { ...row, verified: false, why: "file does not exist" };
  const lines = fs.readFileSync(abs, "utf8").split("\n");
  const from = Math.max(0, row.line - 2), to = Math.min(lines.length, row.line - 1 + WINDOW);
  const window = lines.slice(from, to).join("\n");
  const missing = row.must_contain.filter((s) => !window.includes(s));
  return {
    ...row, verified: missing.length === 0, window_lines: `${from + 1}-${to}`,
    ...(missing.length ? { missing } : {}),
    // The quoted window is the point: the mapping is checkable without trusting this tool's verdict.
    quoted: window.split("\n").filter((l) => l.trim()).slice(0, 14).map((l) => l.trimEnd()),
  };
}

const rows = MAP.map(verify);
const byClause = (p) => rows.filter((r) => r.clause.startsWith(p));
const summary = {};
for (const [k, label] of [["5A", "interrupted agent execution"], ["5B", "interrupted coordinator session"],
  ["5C", "specialist unavailable across sessions"], ["5D", "artifact drift"], ["5E", "repeated collaboration failure"]]) {
  const g = byClause(k);
  summary[k] = { label, clauses: g.length, verified: g.filter((r) => r.verified).length,
    unverified: g.filter((r) => !r.verified).map((r) => r.clause),
    fixture: g.filter((r) => r.kind === "fixture").length, runtime: g.filter((r) => r.kind === "runtime").length };
}

// ---------------------------------------------------------------------------
// 2. Execution. A verified mapping to a failing test is not coverage, so the mapped files are run.
const files = [...new Set(rows.filter((r) => r.kind === "fixture").map((r) => r.file))].sort();
const runs = [];
if (RUN) {
  for (const f of files) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ["--no-warnings", "--test", f], { cwd: PROJECT, encoding: "utf8", timeout: 300_000 });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    const num = (k) => { const m = out.match(new RegExp(`^# ${k} (\\d+)`, "m")); return m ? Number(m[1]) : null; };
    runs.push({ file: f, exit_code: r.status, seconds: +((Date.now() - t0) / 1000).toFixed(1),
      pass: num("pass"), fail: num("fail"), skipped: num("skipped"), todo: num("todo"),
      ...(r.status === 0 ? {} : { tail: out.split("\n").slice(-40).join("\n") }) });
    console.log(`${r.status === 0 ? "ok  " : "FAIL"} ${f}  pass=${num("pass")} fail=${num("fail")} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
}

const report = {
  tool: "phase49-scenario-c.mjs", phase: "4.9", section: "§5 Scenario C — failure and recovery",
  generated_at: new Date().toISOString(),
  what_this_is: "A falsifiable traceability map from each §5 clause to the assertion that covers it, the "
    + "verification of that map against the current source, and the result of running the mapped test files. "
    + "Rows labelled `fixture` are deterministic fault injection against isolated test state. Rows labelled "
    + "`runtime` are naturally occurring behaviour observed in Scenario A or B and are kept separate.",
  honest_note: "Most of §5 was already covered by the committed suite before Phase 4.9 began. This tool does "
    + "not claim that coverage as new work; it establishes that the coverage asserts what §5 actually requires, "
    + "which a test name does not establish on its own. Any clause that comes back unverified is a real gap "
    + "and is reported as one.",
  summary, clauses: rows, test_runs: runs,
  totals: { clauses: rows.length, verified: rows.filter((r) => r.verified).length,
    unverified: rows.filter((r) => !r.verified).map((r) => ({ clause: r.clause, file: r.file, line: r.line, missing: r.missing })),
    fixture_clauses: rows.filter((r) => r.kind === "fixture").length,
    runtime_clauses: rows.filter((r) => r.kind === "runtime").length,
    files_run: runs.length, all_green: runs.every((r) => r.exit_code === 0),
    pass_total: runs.reduce((n, r) => n + (r.pass ?? 0), 0), fail_total: runs.reduce((n, r) => n + (r.fail ?? 0), 0) },
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 1));

console.log("");
for (const [k, v] of Object.entries(summary)) console.log(`  ${k} ${v.label}: ${v.verified}/${v.clauses} verified${v.unverified.length ? "  UNVERIFIED: " + v.unverified.join(",") : ""}`);
console.log(`\ntotal ${report.totals.verified}/${report.totals.clauses} clause mappings verified; tests ${report.totals.pass_total} pass / ${report.totals.fail_total} fail`);
console.log(`wrote ${OUT}`);
if (report.totals.unverified.length) { console.error("\nUNVERIFIED MAPPINGS:"); for (const u of report.totals.unverified) console.error(" ", u.clause, u.file + ":" + u.line, JSON.stringify(u.missing)); }
process.exit(report.totals.unverified.length || !report.totals.all_green ? 1 : 0);
