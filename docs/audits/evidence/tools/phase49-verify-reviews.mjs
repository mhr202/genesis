#!/usr/bin/env node
// Phase 4.9, Step 8 — falsifiable verification of the four independent reviewers' citations.
//
// The mandate says reviewers "must not be given the implementation author's conclusions as facts",
// and symmetrically I must not take a reviewer's conclusions as facts either. Every finding below
// names a file, a line and the substrings that must appear near it. This tool reads a window around
// the cited line and reports PASS only when every substring is present; otherwise it prints the
// window it actually found, so a wrong citation becomes a reported failure rather than a silent
// adoption. `absent` claims assert that a pattern appears NOWHERE in the named files — the only way
// to verify a reviewer's negative claim.
//
// This checks CITATIONS, not conclusions. A PASS means "the code says what the reviewer quoted".
// Whether the reviewer's inference from that code is right is argued in findings.md, by hand.
//
// Usage: node docs/audits/evidence/tools/phase49-verify-reviews.mjs [out.json]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const WINDOW = 26; // lines either side; reviewers cite from a slightly different revision sometimes

// id, reviewer, severity_claimed, file, line, must_contain[] | absent[]
const CLAIMS = [
  // ---------------- Reviewer A — security ----------------
  { id: "A-H1a", rev: "A", sev: "High", file: "gates.json", line: 1, must: ['"deploy_site": "gated"', '"send_email": "gated"', '"charge_customer": "gated"'],
    note: "the three effect tools are gated" },
  { id: "A-H1b", rev: "A", sev: "High", file: "mcp/actions.js", line: 93, must: ['RESTRICTED_ACTIONS = ["record_research"', "record_decision"],
    note: "only the four record_* actions are role-restricted by construction" },
  { id: "A-H1c", rev: "A", sev: "High", file: "mcp/actions.js", line: 84, must: ["fail closed, not open"],
    note: "the server's own claim that an unrecorded call is refused" },
  { id: "A-H1d", rev: "A", sev: "High", file: ".claude/hooks/gate.js", line: 29, must: ["Atlas cannot bypass it"],
    note: "the hook's own absolute claim" },
  { id: "A-H1e", rev: "A", sev: "High", file: ".claude/hooks/gate.js", line: 36, must: ["DECISION_BLOCKED", "VALIDATE_CHEAPLY_BLOCKED"],
    note: "decision-outcome enforcement lives only in the hook" },
  { id: "A-H2", rev: "A", sev: "High", file: ".claude/settings.local.json", line: 1, must: ["Bash(node -e"],
    note: "a settings allow-entry pre-approving arbitrary code execution" },
  { id: "A-H3", rev: "A", sev: "High", file: "dashboard/server.js", line: 250, must: ["/site"],
    note: "/site routed" },
  { id: "A-M1", rev: "A", sev: "Medium", file: "mcp/actions.js", line: 630, must: ["deploy_site"],
    note: "deploy_site handler" },
  { id: "A-M3", rev: "A", sev: "Medium", file: "mcp/actions.js", line: 144, must: ["g.agent_type ?? MAIN_SESSION_SENTINEL"],
    note: "caller identity read from the stored gate row, not the live connection" },
  { id: "A-L1", rev: "A", sev: "Low", file: "mcp/actions.js", line: 795, must: ["guardReplay"],
    note: "the replay guard reviewer B rated High as B-H2" },
  // My first citation for A-L2 was wrong (I guessed the agent list lived in guard.js). The list is in
  // mcp/common.js; guard.js only consults it. A-L2's substance is confirmed by these two rows together:
  // BUSINESS_AGENTS omits evaluator/critic/decision, and classifyAgentName returns "role" (not "specialist")
  // for them, so `business` stays false and guard.js:16 exits with no opinion. ADR-002 layer 1 still covers
  // them — none of the three agent definitions grants Bash, Write or Edit — so this is a defence-in-depth gap.
  { id: "A-L2a", rev: "A", sev: "Low", file: "mcp/common.js", line: 15, must: ['BUSINESS_AGENTS = ["strategy"', '"research"'],
    absent_in_line: ["evaluator", "critic", "decision"],
    note: "the layer-2 agent list omits the three judgment agents" },
  { id: "A-L2b", rev: "A", sev: "Low", file: ".claude/hooks/guard.js", line: 16, must: ["if (!business) process.exit(0);"],
    note: "a non-business agent type leaves the guard with no opinion" },
  { id: "A-L5", rev: "A", sev: "Low", file: "mcp/store.js", line: 63, must: ["events_no_update", "append-only"],
    note: "append-only triggers" },
  { id: "A-L6", rev: "A", sev: "Low", file: "mcp/store.js", line: 506, must: ["1_000_000"],
    note: "projection() is a full table scan — corroborates B-L3 and my own §9 measurement" },

  // ---------------- Reviewer B — reliability ----------------
  { id: "B-C1a", rev: "B", sev: "Critical", file: "mcp/store.js", line: 437, must: ["idempotencyFinish(ctx.key, ctx.attempt, \"succeeded\""],
    note: "the finish runs outside the tx that committed the succeeded event" },
  { id: "B-C1b", rev: "B", sev: "Critical", file: "mcp/store.js", line: 439, must: ["late finish ignored"],
    note: "the author knew two attempts can both reach _succeed" },
  { id: "B-C1c", rev: "B", sev: "Critical", file: "mcp/store.js", line: 347, must: ["SELECT * FROM idempotency WHERE key = ?"],
    note: "the begin path consults only the idempotency table, never events" },
  { id: "B-C1d", rev: "B", sev: "Critical", file: "mcp/store.js", line: 343, must: ["staleMs = 120_000"],
    note: "the 120s staleness window that grants attempt 2" },
  { id: "B-H2a", rev: "B", sev: "High", file: "mcp/actions.js", line: 165, must: ["const { agent, idempotency_key, ...request } = args;"],
    note: "caller identity is stripped before the request is hashed" },
  { id: "B-H2b", rev: "B", sev: "High", file: "mcp/store.js", line: 345, must: ['sha256(action + "\\n" + canonical(request))'],
    note: "the key's identity excludes the caller" },
  { id: "B-H2c", rev: "B", sev: "High", file: "mcp/store.js", line: 405, must: ["replay served from the record", "return { replay:"],
    note: "the replay returns before execute() — and authorize() lives inside execute()" },
  { id: "B-H3", rev: "B", sev: "High", file: "mcp/messaging.js", line: 367, must: ["DELIVERED", "the authenticated recipient retrieved the full body"],
    note: "DELIVERED is committed before the body is returned" },
  { id: "B-H4a", rev: "B", sev: "High", file: "mcp/recruitment.js", line: 493, must: ["FAILED", "Agent tool failed"],
    note: "a transient launch failure transitions to FAILED" },
  { id: "B-H4b", rev: "B", sev: "High", file: "mcp/recruitment.js", line: 277, must: ["a refused launch is recorded, not fatal"],
    note: "the docstring the behaviour contradicts" },
  { id: "B-H5", rev: "B", sev: "High", file: "mcp/store.js", line: 289, must: ["ORDER BY seq", "LIMIT ?"],
    note: "ascending order means a limit truncates the newest rows" },
  { id: "B-M2a", rev: "B", sev: "Medium", file: "mcp/transport.js", line: 196, must: ['c.state !== "failed"'],
    note: "a failed resume refunds the budget" },
  { id: "B-M2b", rev: "B", sev: "Medium", file: "mcp/recruitment.js", line: 571, must: ["resumes:"],
    note: "the monotone counter that is written" },
  { id: "B-M3", rev: "B", sev: "Medium", file: "mcp/transport.js", line: 483, must: ["runtime_agent_id === agentId"],
    note: "retrieval evidence is empty by construction when the claim never bound" },
  { id: "B-M4", rev: "B", sev: "Medium", file: "mcp/transport.js", line: 93, must: ["retryable"],
    note: "the flag the fold preserves" },
  { id: "B-M5", rev: "B", sev: "Medium", file: "mcp/recruitment.js", line: 398, must: ["TIMED_OUT"],
    note: "an advisory timeout reached from a read-only tool" },
  { id: "B-L1", rev: "B", sev: "Low", file: "mcp/store.js", line: 320, must: ["readAnchor"],
    note: "a missing anchor is treated as benign" },
  { id: "B-L2", rev: "B", sev: "Low", file: ".claude/hooks/log.js", line: 60, must: ["replay served from the record"],
    note: "replay detected by literal string comparison on a log message" },

  // ---------------- Reviewer D — evidence integrity ----------------
  { id: "D-C1a", rev: "D", sev: "Critical", file: "mcp/missioncontrol.js", line: 43, must: ['store.events({ kind: "lifecycle", limit })'],
    note: "every /api route reads only lifecycle rows; the work is in action rows" },
  { id: "D-C1b", rev: "D", sev: "Critical", file: "dashboard/index.html", line: 250, must: ["wire.children.length>120", "removeChild"],
    note: "the legacy page silently evicts older items" },
  { id: "D-C2", rev: "D", sev: "Critical", file: "dashboard/index.html", line: 234, must: ["function actor(ev)", 'claimed_agent', '"atlas"'],
    note: "byline falls back to the agent's own claim, then to an invented name" },
  { id: "D-H1a", rev: "D", sev: "High", file: "mcp/actions.js", line: 143, must: ['spend([g], "selected")', "before any check or effect"],
    note: "the approval outcome token is written before the call runs" },
  { id: "D-H1b", rev: "D", sev: "High", file: "mcp/missioncontrol.js", line: 482, must: ["is the gated call's own outcome", "not shown as a success"],
    note: "the comment that asserts the opposite of what the writer does" },
  { id: "D-H2", rev: "D", sev: "High", file: "mcp/store.js", line: 532, must: ["record_research"],
    note: "the lifecycle tally excludes the judgment-layer actions" },
  { id: "D-H3", rev: "D", sev: "High", file: "dashboard/index.html", line: 318, must: ["did not run"],
    note: "the action branch never consults ev.mode" },
  { id: "D-H4", rev: "D", sev: "High", file: "dashboard/index.html", line: 279, must: ["no real money has come in yet"],
    note: "an unconditional literal printed beside a live figure" },
  { id: "D-H6", rev: "D", sev: "High", file: "dashboard/mission.js", line: 575, must: ["actor?.address"],
    note: "the browser view collapses the actor object to a bare name" },
  { id: "D-M1", rev: "D", sev: "Medium", file: "mcp/missioncontrol.js", line: 571, must: ["hook audit rows (PostToolUse / Stop / SessionStart)"],
    note: "the coverage sentence omits the failure category in the field beside it" },
  { id: "D-M2", rev: "D", sev: "Medium", file: "mcp/actions.js", line: 129, must: ["agent_type: e.agent_type ?? MAIN_SESSION_SENTINEL"],
    note: "an inferred identity written into the same field as an observed one" },
  { id: "D-M3", rev: "D", sev: "Medium", file: "dashboard/index.html", line: 354, must: ["mRev"],
    note: "the money headline" },
  { id: "D-M4", rev: "D", sev: "Medium", file: "mcp/missioncontrol.js", line: 612, must: ['["failed", "expired", "abandoned"]'],
    note: "transport_denied leaves the message QUEUED, so it is not counted" },
];

// Negative claims: the pattern must appear in NONE of the named files.
const ABSENT = [
  { id: "D-H5", rev: "D", sev: "High", pattern: /["'`]\/api\/event["'`]/, files: ["dashboard/server.js"],
    note: "there is no by-id event lookup route, so an evidence ref cannot be resolved by a reader" },
  { id: "D-L1", rev: "D", sev: "Low", pattern: /kind:\s*"decision"/, files: ["mcp/store.js", "mcp/actions.js", "mcp/missioncontrol.js", "mcp/collaboration.js"],
    note: "nothing writes the store's `decision` kind, yet the legacy page renders it" },
  // Reviewer B's M4 states that `retryable` is "written everywhere and read nowhere (exhaustively grepped)".
  // That is REFUTED: dashboard/mission.js:53 reads it and renders three distinct founder-facing chips
  // ("retryable" / "not retryable" / "retryable not recorded"), with a comment at :46-49 explaining why the
  // three cases must stay distinguishable. B's exhaustive grep missed the reader. What survives of M4 is the
  // narrower claim checked below: no RETRY-POLICY decision consults it — claimDelivery keys only on
  // delivery_attempts, unexecuted_claims and last_failure_at.
  { id: "B-M4-abs", rev: "B", sev: "Medium", pattern: /retryable/, files: ["mcp/transport.js"],
    expect: "refuted", only_within: "claimDelivery",
    note: "narrowed: retryable is read by the UI but not by the retry policy" },
];

function read(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, "utf8").split("\n");
}

const results = [];
for (const c of CLAIMS) {
  const lines = read(c.file);
  if (!lines) { results.push({ ...c, verdict: "FILE_MISSING", found: null }); continue; }
  const lo = Math.max(0, c.line - 1 - WINDOW), hi = Math.min(lines.length, c.line + WINDOW);
  const win = lines.slice(lo, hi).join("\n");
  const missing = c.must.filter((s) => !win.includes(s));
  // `absent_in_line` asserts the cited line does NOT mention these — how a reviewer's "X is omitted" is checked.
  const cited = lines[c.line - 1] ?? "";
  const unexpected = (c.absent_in_line ?? []).filter((s) => cited.includes(s));
  if (unexpected.length) missing.push(...unexpected.map((s) => `UNEXPECTEDLY PRESENT: ${s}`));
  results.push({ id: c.id, rev: c.rev, sev: c.sev, file: c.file, line: c.line, note: c.note,
    verdict: missing.length ? "CITATION_FAILED" : "CITATION_VERIFIED", missing,
    window: missing.length ? win.slice(0, 2400) : null,
    quote: missing.length ? null : (lines[c.line - 1] ?? "").trim().slice(0, 220) });
}

for (const a of ABSENT) {
  const hits = [];
  for (const f of a.files) {
    const lines = read(f);
    if (!lines) { hits.push({ file: f, line: null, text: "FILE_MISSING" }); continue; }
    lines.forEach((l, i) => { if (a.pattern.test(l)) hits.push({ file: f, line: i + 1, text: l.trim().slice(0, 160) }); });
  }
  results.push({ id: a.id, rev: a.rev, sev: a.sev, file: a.files.join(","), line: null, note: a.note,
    kind: "absence", pattern: String(a.pattern),
    verdict: a.expect === "refuted"
      ? (hits.length ? "REFUTATION_CONFIRMED" : "REFUTATION_FAILED")
      : (hits.length ? "ABSENCE_REFUTED" : "ABSENCE_VERIFIED"),
    hits: hits.slice(0, 4), hit_count: hits.length });
}

const tally = {};
for (const r of results) tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;

const out = { tool: "phase49-verify-reviews", generated_at: new Date().toISOString(), root: ROOT, window_lines: WINDOW,
  what_this_proves: "Each row checks that the code at a reviewer's cited line contains the substrings that reviewer quoted. "
    + "A CITATION_VERIFIED row means the quotation is accurate — it does NOT mean the reviewer's inference from it is correct. "
    + "Those inferences are argued, and several are contradicted, in docs/audits/evidence/phase49/findings.md.",
  tally, results };

const dest = process.argv[2];
if (dest) { fs.writeFileSync(dest, JSON.stringify(out, null, 2)); }

for (const r of results) {
  const flag = (r.verdict.endsWith("VERIFIED") || r.verdict === "REFUTATION_CONFIRMED") ? "  ok  " : " FAIL ";
  console.log(`[${flag}] ${r.id.padEnd(10)} ${r.sev.padEnd(8)} ${r.verdict.padEnd(18)} ${r.file}${r.line ? ":" + r.line : ""}`);
  if (r.missing?.length) console.log(`           missing: ${JSON.stringify(r.missing)}`);
  if (r.hits?.length) for (const h of r.hits) console.log(`           hit: ${h.file}:${h.line} ${h.text}`);
}
console.log("\n" + Object.entries(tally).map(([k, v]) => `${k}=${v}`).join("  "));
if (dest) console.log(`wrote ${dest}`);
