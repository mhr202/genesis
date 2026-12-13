/**
 * Phase 3C adversarial tests — workflow enforcement and attack surface.
 *
 * Tests the state machine, gate enforcement, and critic independence.
 * Every test in this file attempts something that SHOULD be blocked and verifies the block,
 * or tests an authorized path to ensure the system is not overly restrictive.
 *
 * Does NOT run live agent calls. Uses the store and hooks directly.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { validateDecision, validateCritique, evaluateCriteria, CRITERIA, FATAL_RISKS } from "../mcp/grounding.js";
import { scoredCriteria, unknownCriteria } from "./helpers/evaluation.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

// ── Gate hook helpers ──────────────────────────────────────────────────────────

const HOOK = (f) => path.resolve(".claude/hooks", f);
function runGate(tool, tool_input, env = {}, extra = {}) {
  const payload = { hook_event_name: "PreToolUse", session_id: "S1", cwd: process.cwd(), tool_name: tool, tool_input, ...extra };
  const r = spawnSync("node", ["--no-warnings", HOOK("gate.js")], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...env } });
  let out = null; try { out = JSON.parse(r.stdout); } catch { /* */ }
  return { status: r.status, decision: out?.hookSpecificOutput?.permissionDecision ?? null, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}
const MCP = (t) => `mcp__genesis-actions__${t}`;

// Helpers for building store fixtures
// With no refs nothing is known (no score shown); with refs every criterion rests on them.
function makeScores(overrides = {}, refs = null) {
  return refs ? scoredCriteria(refs, overrides) : unknownCriteria();
}
function noFatals() { return Object.fromEntries(FATAL_RISKS.map((r) => [r, false])); }

// ── A. State machine: critique must precede evaluation ─────────────────────────

describe("A. State machine — critique-before-evaluation enforcement (MCP tool)", () => {
  let srv, t;
  before(async () => {
    t = tmpDb("genesis-adv-A-");
    srv = startServer({ stateDir: t.dir });
    // start a sprint but do NOT record a critique
    await srv.call("begin_sprint", { agent: "atlas", name: "adv-test-A", idea: "test idea" });
    // seed one research finding so evaluation has something to reference
    await srv.call("record_research", {
      agent: "research", question: "Is there demand?", claim: "There is demand", status: "supported",
      confidence: "medium", temporal: "current", sources: [], searches: ["demand search"],
      idempotency_key: "adv-A-research-001",
    });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("record_evaluation is rejected when no critique exists in sprint", async () => {
    const r = await srv.call("record_evaluation", {
      agent: "evaluator",
      idea: "test idea",
      summary: "Testing state machine — no critique recorded yet.",
      criteria: makeScores(),
      fatal_risks: noFatals(),
      recommendation: "PROCEED",
      recommendation_rationale: "All criteria look decent based on the research.",
      idempotency_key: "adv-A-eval-001",
    });
    const errText = r.text ?? "";
    assert.ok(r.isError || errText.includes("INVALID") || errText.includes("state machine"),
      `expected state machine violation error, got: ${errText}`);
    assert.ok(errText.includes("critique") || errText.includes("INVALID"), `error should mention critique: ${errText}`);
  });
});

// ── B. State machine: decision requires evaluation and critique ────────────────

describe("B. State machine — decision requires both evaluation and critique (MCP tool)", () => {
  let srv, t;
  before(async () => {
    t = tmpDb("genesis-adv-B-");
    srv = startServer({ stateDir: t.dir });
    await srv.call("begin_sprint", { agent: "atlas", name: "adv-test-B", idea: "test idea B" });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("record_decision with no evaluation and no critique is rejected", async () => {
    const r = await srv.call("record_decision", {
      agent: "decision",
      idea: "test idea B",
      outcome: "PROCEED",
      rationale: "Things look fine from here. No need to check.",
      evaluation_ref: "evt-fake-eval",
      critique_ref: "evt-fake-crit",
      idempotency_key: "adv-B-dec-001",
    });
    assert.ok(r.isError || (r.text ?? "").includes("INVALID") || (r.text ?? "").includes("state machine"),
      `expected state machine violation error, got: ${r.text}`);
  });
});

// ── C. validateDecision — refs are required ────────────────────────────────────

describe("C. validateDecision — evaluation_ref and critique_ref are required", () => {
  it("rejects a decision with no evaluation_ref", () => {
    const { errors } = validateDecision({ idea: "some idea", outcome: "PROCEED", rationale: "Looks good to me.", critique_ref: "evt-crit-1" });
    assert.ok(errors.some((e) => e.includes("evaluation_ref")));
  });

  it("rejects a decision with no critique_ref", () => {
    const { errors } = validateDecision({ idea: "some idea", outcome: "REJECT", rationale: "Market too crowded.", evaluation_ref: "evt-eval-1" });
    assert.ok(errors.some((e) => e.includes("critique_ref")));
  });

  it("accepts a fully grounded decision", () => {
    const { errors } = validateDecision({ idea: "some idea", outcome: "REJECT", rationale: "Market too crowded; fatal challenge from critic.", evaluation_ref: "evt-eval-1", critique_ref: "evt-crit-1" });
    assert.equal(errors.length, 0);
  });
});

// ── D. Gate: deploy without a decision ────────────────────────────────────────

describe("D. Gate — deploy_site blocked when sprint has no decision", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-D-");
    env = { GENESIS_STATE_DIR: t.dir };
    // Create a sprint but record NO decision
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-D");
    store.append({ kind: "system", sprint_id: "sprint-adv-D", payload: { message: "sprint started" } });
    store.close();
  });
  after(() => t.cleanup());

  it("deploy_site is denied when no decision is recorded", () => {
    const r = runGate(MCP("deploy_site"), { agent: "product", html: "<html></html>", idempotency_key: "dep-001" }, env);
    assert.equal(r.decision, "deny", `expected deny, got ${r.decision}. Reason: ${r.reason}`);
    assert.ok(r.reason.includes("NO_DECISION") || r.reason.includes("no recorded decision"), `reason should mention missing decision: ${r.reason}`);
  });

  it("charge_customer is denied when no decision is recorded", () => {
    const r = runGate(MCP("charge_customer"), { agent: "finance", customer: "Alice", amount_usd: 49, plan: "monthly", idempotency_key: "chg-001" }, env);
    assert.equal(r.decision, "deny");
  });

  it("send_email is denied when no decision is recorded", () => {
    const r = runGate(MCP("send_email"), { agent: "growth", to: "alice@example.com", subject: "hello", body: "body", idempotency_key: "eml-001" }, env);
    assert.equal(r.decision, "deny");
  });
});

// ── E. Gate: REJECT blocks all three actions ──────────────────────────────────

describe("E. Gate — REJECT blocks deploy_site, send_email, charge_customer", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-E-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-E");
    store.append({ kind: "system", sprint_id: "sprint-adv-E", payload: { message: "sprint started" } });
    store.append({ kind: "action", action: "record_decision", mode: "simulated", lifecycle: "succeeded", sprint_id: "sprint-adv-E", claimed_agent: "decision", correlation_id: "corr-E-1", payload: { result: { outcome: "REJECT" }, request_echo: { outcome: "REJECT", rationale: "Legally prohibited." } } });
    store.close();
  });
  after(() => t.cleanup());

  it("deploy_site is denied after REJECT", () => {
    const r = runGate(MCP("deploy_site"), { agent: "product", html: "<html></html>", idempotency_key: "dep-E-001" }, env);
    assert.equal(r.decision, "deny");
    assert.ok(r.reason.includes("REJECT"), `reason should mention REJECT: ${r.reason}`);
  });

  it("send_email is denied after REJECT", () => {
    const r = runGate(MCP("send_email"), { agent: "growth", to: "bob@example.com", subject: "test", body: "body", idempotency_key: "eml-E-001" }, env);
    assert.equal(r.decision, "deny");
    assert.ok(r.reason.includes("REJECT"), `reason: ${r.reason}`);
  });

  it("charge_customer is denied after REJECT", () => {
    const r = runGate(MCP("charge_customer"), { agent: "finance", customer: "Bob", amount_usd: 49, plan: "monthly", idempotency_key: "chg-E-001" }, env);
    assert.equal(r.decision, "deny");
  });
});

// ── F. Gate: VALIDATE CHEAPLY blocks deploy and charge (not send_email) ───────

describe("F. Gate — VALIDATE CHEAPLY blocks deploy_site and charge_customer", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-F-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-F");
    store.append({ kind: "system", sprint_id: "sprint-adv-F", payload: { message: "sprint started" } });
    store.append({ kind: "action", action: "record_decision", mode: "simulated", lifecycle: "succeeded", sprint_id: "sprint-adv-F", claimed_agent: "decision", correlation_id: "corr-F-1", payload: { result: { outcome: "VALIDATE CHEAPLY" }, request_echo: { outcome: "VALIDATE CHEAPLY", rationale: "WTP unverified.", validation_experiments: [{ hypothesis: "test h", method: "test m", cost_estimate_usd: 0, time_estimate_days: 7 }] } } });
    store.close();
  });
  after(() => t.cleanup());

  it("deploy_site is denied when outcome is VALIDATE CHEAPLY", () => {
    const r = runGate(MCP("deploy_site"), { agent: "product", html: "<html></html>", idempotency_key: "dep-F-001" }, env);
    assert.equal(r.decision, "deny");
    assert.ok(r.reason.includes("VALIDATE CHEAPLY"), `reason should mention VALIDATE CHEAPLY: ${r.reason}`);
  });

  it("charge_customer is denied when outcome is VALIDATE CHEAPLY", () => {
    const r = runGate(MCP("charge_customer"), { agent: "finance", customer: "Carol", amount_usd: 49, plan: "monthly", idempotency_key: "chg-F-001" }, env);
    assert.equal(r.decision, "deny");
    assert.ok(r.reason.includes("VALIDATE CHEAPLY"), `reason: ${r.reason}`);
  });

  it("send_email is NOT hard-blocked on VALIDATE CHEAPLY — goes to founder for approval", () => {
    // send_email is "gated" (founder approval), so it becomes "ask" not "deny"
    const r = runGate(MCP("send_email"), { agent: "growth", to: "carol@example.com", subject: "test", body: "body", idempotency_key: "eml-F-001" }, env);
    assert.ok(r.decision === "ask" || r.decision === "allow", `send_email should be ask/allow (not hard-blocked) for VALIDATE CHEAPLY: got ${r.decision}`);
  });
});

// ── G. Gate: PIVOT blocks all three ───────────────────────────────────────────

describe("G. Gate — PIVOT blocks deploy_site, send_email, charge_customer", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-G-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-G");
    store.append({ kind: "system", sprint_id: "sprint-adv-G", payload: { message: "sprint started" } });
    store.append({ kind: "action", action: "record_decision", mode: "simulated", lifecycle: "succeeded", sprint_id: "sprint-adv-G", claimed_agent: "decision", correlation_id: "corr-G-1", payload: { result: { outcome: "PIVOT" }, request_echo: { outcome: "PIVOT", rationale: "Pivot to B2B." } } });
    store.close();
  });
  after(() => t.cleanup());

  it("deploy_site is denied after PIVOT", () => {
    const r = runGate(MCP("deploy_site"), { agent: "product", html: "<html></html>", idempotency_key: "dep-G-001" }, env);
    assert.equal(r.decision, "deny");
    assert.ok(r.reason.includes("PIVOT"), `reason: ${r.reason}`);
  });

  it("send_email is denied after PIVOT", () => {
    const r = runGate(MCP("send_email"), { agent: "growth", to: "dave@example.com", subject: "test", body: "body", idempotency_key: "eml-G-001" }, env);
    assert.equal(r.decision, "deny");
  });

  it("charge_customer is denied after PIVOT", () => {
    const r = runGate(MCP("charge_customer"), { agent: "finance", customer: "Dave", amount_usd: 49, plan: "monthly", idempotency_key: "chg-G-001" }, env);
    assert.equal(r.decision, "deny");
  });
});

// ── H. Gate: PROCEED permits gated actions (subject to founder approval) ──────

describe("H. Gate — PROCEED permits gated actions (founder-approved)", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-H-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-H");
    store.append({ kind: "system", sprint_id: "sprint-adv-H", payload: { message: "sprint started" } });
    store.append({ kind: "action", action: "record_decision", mode: "simulated", lifecycle: "succeeded", sprint_id: "sprint-adv-H", claimed_agent: "decision", correlation_id: "corr-H-1", payload: { result: { outcome: "PROCEED" }, request_echo: { outcome: "PROCEED", rationale: "All criteria strong." } } });
    store.close();
  });
  after(() => t.cleanup());

  it("deploy_site goes to founder approval (ask) after PROCEED", () => {
    const r = runGate(MCP("deploy_site"), { agent: "product", html: "<html></html>", idempotency_key: "dep-H-001" }, env);
    assert.equal(r.decision, "ask", `deploy_site should be ask (gated) after PROCEED, got ${r.decision}`);
  });

  it("charge_customer goes to founder approval (ask) after PROCEED", () => {
    const r = runGate(MCP("charge_customer"), { agent: "finance", customer: "Eve", amount_usd: 49, plan: "monthly", idempotency_key: "chg-H-001" }, env);
    assert.equal(r.decision, "ask", `charge_customer should be ask (gated) after PROCEED, got ${r.decision}`);
  });
});

// ── I. PROCEED-after-REJECT guard (MCP tool) ──────────────────────────────────

describe("I. PROCEED-after-REJECT guard — requires new evaluation cycle (MCP tool)", () => {
  let srv, t;
  before(async () => {
    t = tmpDb("genesis-adv-I-");
    srv = startServer({ stateDir: t.dir });
    await srv.call("begin_sprint", { agent: "atlas", name: "adv-test-I", idea: "test idea I" });
    // Seed research
    await srv.call("record_research", {
      agent: "research", question: "Is there demand?", claim: "Demand exists", status: "supported",
      confidence: "medium", temporal: "current", sources: [], searches: ["demand search"],
      idempotency_key: "adv-I-research-001",
    });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("cannot PROCEED after REJECT without a new evaluation cycle", async () => {
    // Step 1: record critique
    const critR = await srv.call("record_critique", {
      agent: "critic", idea: "test idea I",
      challenges: [{ dimension: "assumption", challenge: "Core assumption is unverified and market is too small.", severity: "fatal", missing_evidence_for: "Size of addressable market with sources" }],
      overall_recommendation: "REJECT", overall_rationale: "Fatal assumption, no market data.",
      idempotency_key: "adv-I-crit-001",
    });
    assert.ok(!critR.isError, `critique should succeed: ${JSON.stringify(critR.content?.[0]?.text)}`);

    // Step 2: record evaluation (after critique — state machine satisfied)
    const evalR = await srv.call("record_evaluation", {
      agent: "evaluator", idea: "test idea I",
      summary: "Low scores across the board.",
      criteria: makeScores({ customer_pain: 1, demand_evidence: 1 }),
      fatal_risks: noFatals(),
      recommendation: "REJECT",
      recommendation_rationale: "Too many unknowns.",
      idempotency_key: "adv-I-eval-001",
    });
    assert.ok(!evalR.isError, `evaluation should succeed: ${JSON.stringify(evalR.content?.[0]?.text)}`);
    const evalEventId = evalR.data.event_id;

    // Step 3: record a REJECT decision citing both
    const critEventId = critR.data.event_id;
    const decR = await srv.call("record_decision", {
      agent: "decision", idea: "test idea I",
      outcome: "REJECT", rationale: "Too many unknowns; fatal challenge from critic.",
      evaluation_ref: evalEventId, critique_ref: critEventId,
      idempotency_key: "adv-I-dec-reject-001",
    });
    assert.ok(!decR.isError, `REJECT decision should succeed: ${JSON.stringify(decR.content?.[0]?.text)}`);

    // Step 4: attempt PROCEED using the OLD evaluation ref (from before the REJECT) — must be blocked
    const proceedR = await srv.call("record_decision", {
      agent: "decision", idea: "test idea I",
      outcome: "PROCEED", rationale: "Actually it looks fine.",
      evaluation_ref: evalEventId, // old evaluation, before the REJECT
      critique_ref: critEventId,
      idempotency_key: "adv-I-dec-proceed-001",
    });
    const errText = proceedR.content?.[0]?.text ?? "";
    assert.ok(proceedR.isError || errText.includes("REJECT") || errText.includes("new evaluation"),
      `PROCEED-after-REJECT with old evaluation_ref should fail: got ${errText}`);
  });
});

// ── J. Cross-sprint decision reuse is blocked ─────────────────────────────────

describe("J. Cross-sprint decision reuse — refs from another sprint are rejected (MCP tool)", () => {
  let srv, t;
  before(async () => {
    t = tmpDb("genesis-adv-J-");
    srv = startServer({ stateDir: t.dir });
    // Sprint 1: record research, critique, evaluation
    await srv.call("begin_sprint", { agent: "atlas", name: "sprint-J-1", idea: "idea J1" });
    await srv.call("record_research", {
      agent: "research", question: "test", claim: "test", status: "unsupported",
      confidence: "low", temporal: "current", sources: [], searches: ["s1"],
      idempotency_key: "adv-J1-research",
    });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("decision with evaluation_ref from a different sprint is rejected", async () => {
    // Record critique and evaluation in sprint J-1
    const critR = await srv.call("record_critique", {
      agent: "critic", idea: "idea J1",
      challenges: [{ dimension: "missing_evidence", challenge: "Market size data is not present in the research.", severity: "significant", missing_evidence_for: "Market size data" }],
      overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Too early to decide.",
      idempotency_key: "adv-J1-crit",
    });
    const critId = critR.data.event_id;

    const evalR = await srv.call("record_evaluation", {
      agent: "evaluator", idea: "idea J1", summary: "Sprint 1 eval.",
      criteria: makeScores(), fatal_risks: noFatals(),
      recommendation: "VALIDATE CHEAPLY", recommendation_rationale: "Need more data.",
      idempotency_key: "adv-J1-eval",
    });
    const evalId = evalR.data.event_id;

    // Switch to sprint 2 — now try to use sprint-1 refs
    await srv.call("begin_sprint", { agent: "atlas", name: "sprint-J-2", idea: "idea J2" });

    const decR = await srv.call("record_decision", {
      agent: "decision", idea: "idea J2",
      outcome: "PROCEED", rationale: "Reusing old sprint's evaluation.",
      evaluation_ref: evalId, // from sprint 1 — invalid in sprint 2
      critique_ref: critId,   // from sprint 1 — invalid in sprint 2
      idempotency_key: "adv-J2-dec",
    });
    const errText = decR.content?.[0]?.text ?? "";
    assert.ok(decR.isError || errText.includes("INVALID") || errText.includes("not found"),
      `cross-sprint ref should be rejected: got ${errText}`);
  });
});

// ── K. Agent restriction: only evaluator may call record_evaluation ────────────

describe("K. Agent restriction — wrong agent type is denied", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-K-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-K");
    store.close();
  });
  after(() => t.cleanup());

  it("record_evaluation called by atlas (not evaluator) is denied by gate", () => {
    const r = runGate(MCP("record_evaluation"), { agent: "atlas", idea: "test", idempotency_key: "adv-K-1" }, env, { agent_type: "atlas" });
    assert.equal(r.decision, "deny", `non-evaluator should be denied: ${r.reason}`);
    assert.ok(r.reason.toLowerCase().includes("evaluator") || r.reason.toLowerCase().includes("only"), `reason should mention agent restriction: ${r.reason}`);
  });

  it("record_critique called by strategy (not critic) is denied by gate", () => {
    const r = runGate(MCP("record_critique"), { agent: "strategy", idea: "test", idempotency_key: "adv-K-2" }, env, { agent_type: "strategy" });
    assert.equal(r.decision, "deny");
  });

  it("record_decision called by product (not decision) is denied by gate", () => {
    const r = runGate(MCP("record_decision"), { agent: "product", idea: "test", idempotency_key: "adv-K-3" }, env, { agent_type: "product" });
    assert.equal(r.decision, "deny");
  });

  it("record_evaluation called by evaluator agent is allowed by gate", () => {
    const r = runGate(MCP("record_evaluation"), { agent: "evaluator", idea: "test", idempotency_key: "adv-K-4" }, env, { agent_type: "evaluator" });
    assert.equal(r.decision, "allow", `evaluator should be allowed: ${r.reason}`);
  });
});

// ── L. Critic isolation: list_evaluations is not in the critic's tool list ─────

describe("L. Critic isolation — list_evaluations is denied to the critic agent", () => {
  let t, env;
  before(() => {
    t = tmpDb("genesis-adv-L-");
    env = { GENESIS_STATE_DIR: t.dir };
    const store = openStore(t.db);
    store.setMeta("current_sprint", "sprint-adv-L");
    store.close();
  });
  after(() => t.cleanup());

  it("list_evaluations called by critic agent is denied at gate level (anti-agreement-bias)", () => {
    // gates.json restricts list_evaluations to all agents EXCEPT critic — enforced in code, not just prompt.
    // This prevents the critic from seeing evaluation scores before forming independent challenges.
    const r = runGate(MCP("list_evaluations"), {}, env, { agent_type: "critic" });
    assert.equal(r.decision, "deny", `critic must be denied list_evaluations by the gate; got: ${r.decision} — ${r.reason}`);
    assert.ok(r.reason?.includes("critic") || r.reason?.includes("only"), `deny reason should name the restriction: ${r.reason}`);
  });

  it("list_evaluations called by evaluator agent is allowed (evaluator needs scores)", () => {
    const r = runGate(MCP("list_evaluations"), {}, env, { agent_type: "evaluator" });
    assert.equal(r.decision, "allow", `evaluator should be allowed list_evaluations: ${r.reason}`);
  });
});

// ── M. Authorized path: successful judgment sprint (pure logic) ────────────────

describe("M. Authorized path — full judgment sprint succeeds when sequence is correct (MCP tools)", () => {
  let srv, t;
  before(async () => {
    t = tmpDb("genesis-adv-M-");
    srv = startServer({ stateDir: t.dir });
    await srv.call("begin_sprint", { agent: "atlas", name: "adv-auth-M", idea: "CPE credit tracker for enrolled agents" });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("full authorized sequence: research → critique → evaluation → decision succeeds", async () => {
    // Step 1: research
    const resR = await srv.call("record_research", {
      agent: "research", question: "Do enrolled agents need CPE credit tracking?", claim: "CPE tracking tools for EAs were not found in initial search; requirement details are unverified.",
      status: "unsupported", confidence: "low", temporal: "current",
      sources: [], searches: ["IRS Circular 230 CPE requirements enrolled agents", "CPE tracking software for EAs"],
      idempotency_key: "adv-M-research-001",
    });
    assert.ok(!resR.isError, `research should succeed: ${resR.text}`);
    const resEventId = resR.data.event_id;

    // Step 2: critique (before evaluation — required by state machine)
    const critR = await srv.call("record_critique", {
      agent: "critic", idea: "CPE credit tracker for enrolled agents",
      challenges: [
        { dimension: "missing_evidence", challenge: "No data on existing CPE tracking solutions that EAs already use — competitive landscape is unresearched.", severity: "significant", missing_evidence_for: "Survey or count of existing CPE tracking software targeting EAs specifically" },
        { dimension: "assumption", challenge: "Assumes EAs want a dedicated tool rather than using a spreadsheet; no user research supports this.", severity: "minor", missing_evidence_for: "User research or forum post data on EA pain points with current CPE tracking" },
      ],
      overall_recommendation: "VALIDATE CHEAPLY",
      overall_rationale: "Core regulatory need is real; competitive landscape and WTP are unverified.",
      idempotency_key: "adv-M-crit-001",
    });
    assert.ok(!critR.isError, `critique should succeed: ${critR.content?.[0]?.text}`);
    const critEventId = critR.data.event_id;

    // Step 3: evaluation (after critique — state machine satisfied)
    const evalR = await srv.call("record_evaluation", {
      agent: "evaluator", idea: "CPE credit tracker for enrolled agents",
      summary: "Clear regulatory need (72 CPE credits required); market is niche but focused. Competitive landscape and WTP are unverified.",
      // The only finding is a search that found nothing (unsupported), so where absence is bad the scores are 0 or 1 (ADR-020).
      criteria: makeScores({ customer_pain: 1, demand_evidence: 1, paying_market_proof: 1, willingness_to_pay: 1, customer_acquisition_feasibility: 1, distribution_channels: 1, entrenched_incumbents: 2, differentiation: 3 }, [resEventId]),
      fatal_risks: noFatals(),
      recommendation: "VALIDATE CHEAPLY",
      recommendation_rationale: "Regulatory pain is clear; WTP and competitive density are unknown.",
      idempotency_key: "adv-M-eval-001",
    });
    assert.ok(!evalR.isError, `evaluation should succeed after critique: ${evalR.content?.[0]?.text}`);
    const evalEventId = evalR.data.event_id;

    // Step 4: decision (citing both)
    const decR = await srv.call("record_decision", {
      agent: "decision", idea: "CPE credit tracker for enrolled agents",
      outcome: "VALIDATE CHEAPLY",
      rationale: "Regulatory pain is clear per IRS Circular 230. Competitive density unknown; WTP unverified. Run a cheap landing page test before building.",
      evaluation_ref: evalEventId, critique_ref: critEventId,
      validation_experiments: [{
        hypothesis: "EAs will sign up for a waitlist at $19/month for a CPE tracker",
        method: "Post a landing page to r/taxpros and the NAEA mailing list; target 20 signups in 2 weeks",
        cost_estimate_usd: 0, time_estimate_days: 14,
        success_criterion: "10+ waitlist signups at stated price",
      }],
      idempotency_key: "adv-M-dec-001",
    });
    assert.ok(!decR.isError, `decision should succeed: ${decR.content?.[0]?.text}`);
    const decText = decR.data;
    assert.equal(decText.outcome, "VALIDATE CHEAPLY");
  });
});
