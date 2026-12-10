import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { validateDecision, DECISION_OUTCOMES } from "../mcp/grounding.js";
import { openStore } from "../mcp/store.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Pure logic tests (validateDecision) ─────────────────────────────────────

function baseExperiment(overrides = {}) {
  return {
    hypothesis: "Solo accountants will pay $49/month for a weekly tax compliance newsletter.",
    method: "Post a pre-order landing page to 3 accounting forums and target 20 sign-ups in 2 weeks.",
    cost_estimate_usd: 0,
    time_estimate_days: 14,
    success_criterion: "10+ pre-orders at $49",
    ...overrides,
  };
}

function baseDecision(overrides = {}) {
  return {
    idea: "A paid weekly newsletter for solo accountants",
    outcome: "PROCEED",
    rationale: "Strong demand evidence from research; competitive landscape is favorable; unit economics are plausible.",
    evaluation_ref: "evt-eval-001",
    critique_ref: "evt-crit-001",
    ...overrides,
  };
}

describe("validateDecision — constants", () => {
  it("exports 4 decision outcomes", () => assert.equal(DECISION_OUTCOMES.length, 4));
});

describe("validateDecision — valid input", () => {
  it("accepts a complete PROCEED decision", () => {
    const { errors } = validateDecision(baseDecision());
    assert.equal(errors.length, 0);
  });

  it("accepts REJECT with no validation experiments", () => {
    const { errors } = validateDecision(baseDecision({ outcome: "REJECT", rationale: "Legally prohibited in all target states — confirmed by state bar research." }));
    assert.equal(errors.length, 0);
  });

  it("accepts VALIDATE CHEAPLY with validation experiments", () => {
    const { errors } = validateDecision(baseDecision({
      outcome: "VALIDATE CHEAPLY",
      rationale: "Demand is plausible but willingness-to-pay is entirely unverified assumption.",
      validation_experiments: [baseExperiment()],
    }));
    assert.equal(errors.length, 0);
  });

  it("rejects omitted evaluation_ref", () => {
    const dec = baseDecision({ outcome: "PIVOT", rationale: "The solo accountant market is too small; pivot to small accounting firms." });
    delete dec.evaluation_ref;
    const { errors } = validateDecision(dec);
    assert.ok(errors.some((e) => e.includes("evaluation_ref")), `expected evaluation_ref error, got: ${errors.join("; ")}`);
  });

  it("rejects omitted critique_ref", () => {
    const dec = baseDecision({ outcome: "PIVOT", rationale: "The solo accountant market is too small; pivot to small accounting firms." });
    delete dec.critique_ref;
    const { errors } = validateDecision(dec);
    assert.ok(errors.some((e) => e.includes("critique_ref")), `expected critique_ref error, got: ${errors.join("; ")}`);
  });

  it("warns when validation_experiments are provided for non-VALIDATE CHEAPLY outcome", () => {
    const { errors, warnings } = validateDecision(baseDecision({
      outcome: "PROCEED",
      validation_experiments: [baseExperiment()],
    }));
    assert.equal(errors.length, 0);
    assert.ok(warnings.some((w) => w.includes("PROCEED")));
  });

  it("accepts PIVOT with a rationale", () => {
    const { errors } = validateDecision(baseDecision({ outcome: "PIVOT", rationale: "Solo accountant segment too price-sensitive; pivot to SMB accounting teams." }));
    assert.equal(errors.length, 0);
  });
});

describe("validateDecision — VALIDATE CHEAPLY requirements", () => {
  it("rejects VALIDATE CHEAPLY with no validation_experiments", () => {
    const { errors } = validateDecision(baseDecision({ outcome: "VALIDATE CHEAPLY", rationale: "Need to validate willingness to pay before building anything." }));
    assert.ok(errors.some((e) => e.includes("validation_experiment")));
  });

  it("rejects VALIDATE CHEAPLY with empty validation_experiments array", () => {
    const { errors } = validateDecision(baseDecision({ outcome: "VALIDATE CHEAPLY", rationale: "Need to validate willingness to pay.", validation_experiments: [] }));
    assert.ok(errors.some((e) => e.includes("validation_experiment")));
  });

  it("rejects experiment with missing hypothesis", () => {
    const exp = baseExperiment({ hypothesis: "too short" });
    const { errors } = validateDecision(baseDecision({ outcome: "VALIDATE CHEAPLY", rationale: "Validate demand first.", validation_experiments: [exp] }));
    assert.ok(errors.some((e) => e.includes("hypothesis")));
  });

  it("rejects experiment with negative cost estimate", () => {
    const exp = baseExperiment({ cost_estimate_usd: -10 });
    const { errors } = validateDecision(baseDecision({ outcome: "VALIDATE CHEAPLY", rationale: "Validate demand first.", validation_experiments: [exp] }));
    assert.ok(errors.some((e) => e.includes("cost_estimate_usd")));
  });

  it("rejects experiment with zero time estimate", () => {
    const exp = baseExperiment({ time_estimate_days: 0 });
    const { errors } = validateDecision(baseDecision({ outcome: "VALIDATE CHEAPLY", rationale: "Validate demand first.", validation_experiments: [exp] }));
    assert.ok(errors.some((e) => e.includes("time_estimate_days")));
  });

  it("accepts multiple validation experiments", () => {
    const { errors } = validateDecision(baseDecision({
      outcome: "VALIDATE CHEAPLY",
      rationale: "Two key assumptions need validation before committing.",
      validation_experiments: [baseExperiment(), baseExperiment({ hypothesis: "Accountants prefer email over Slack for professional content delivery.", method: "Survey 30 existing newsletter subscribers across accounting forums.", cost_estimate_usd: 50, time_estimate_days: 7 })],
    }));
    assert.equal(errors.length, 0);
  });
});

describe("validateDecision — validation errors", () => {
  it("rejects missing idea", () => {
    const { errors } = validateDecision(baseDecision({ idea: "ab" }));
    assert.ok(errors.some((e) => e.includes("idea")));
  });

  it("rejects invalid outcome", () => {
    const { errors } = validateDecision(baseDecision({ outcome: "MAYBE" }));
    assert.ok(errors.some((e) => e.includes("outcome")));
  });

  it("rejects short rationale", () => {
    const { errors } = validateDecision(baseDecision({ rationale: "too short" }));
    assert.ok(errors.some((e) => e.includes("rationale")));
  });

  it("rejects empty evaluation_ref string", () => {
    const { errors } = validateDecision(baseDecision({ evaluation_ref: "" }));
    assert.ok(errors.some((e) => e.includes("evaluation_ref")));
  });

  it("returns errors for null input", () => {
    const { errors } = validateDecision(null);
    assert.ok(errors.length > 0);
  });
});

// ── Integration tests (record_decision via the store) ────────────────────────

describe("record_decision — store integration", () => {
  let store, tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-dec-"));
    store = openStore(path.join(tmpDir, "test.db"));
    store.setMeta("current_sprint", "sprint-dec-test");
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("records a PROCEED decision", async () => {
    const r = await store.runActionAsync({
      key: "dec-001", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-dec-001",
      execute: async () => ({
        result: { recorded: true, outcome: "PROCEED", warnings: [] },
        request_echo: { idea: "newsletter", outcome: "PROCEED", rationale: "Strong demand, favorable market.", evaluation_ref: null, critique_ref: null, validation_experiments: [], warnings: [] },
        evidence: [],
      }),
    });
    assert.equal(r.result.outcome, "PROCEED");
    assert.equal(r.replayed, false);
  });

  it("records a VALIDATE CHEAPLY decision with experiments", async () => {
    const r = await store.runActionAsync({
      key: "dec-validate-001", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-dec-validate",
      execute: async () => ({
        result: { recorded: true, outcome: "VALIDATE CHEAPLY", warnings: [] },
        request_echo: { outcome: "VALIDATE CHEAPLY", validation_experiments: [{ hypothesis: "Accountants will pay $49", method: "Pre-order landing page", cost_estimate_usd: 0, time_estimate_days: 14 }] },
        evidence: [],
      }),
    });
    assert.equal(r.result.outcome, "VALIDATE CHEAPLY");
  });

  it("decision events appear in store query", () => {
    const evs = store.events({ limit: 1000 });
    const decEvs = evs.filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    assert.ok(decEvs.length >= 1);
  });

  it("REJECT decision can be found in the store", async () => {
    const r = await store.runActionAsync({
      key: "dec-reject-001", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-dec-reject",
      execute: async () => ({
        result: { recorded: true, outcome: "REJECT", warnings: [] },
        request_echo: { outcome: "REJECT", rationale: "Legally prohibited in all target markets." },
        evidence: [],
      }),
    });
    assert.equal(r.result.outcome, "REJECT");
    // Verify it is findable as the latest decision
    const decisions = store.events({ sprintId: "sprint-dec-test", limit: 1000 })
      .filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    const latest = decisions[decisions.length - 1];
    const outcome = latest.payload?.result?.outcome ?? latest.payload?.request_echo?.outcome;
    assert.equal(outcome, "REJECT");
  });

  it("REJECT gate check logic: latest REJECT blocks tools", () => {
    // Simulate the gate.js check logic (mirrors what gate.js does)
    const sid = store.getMeta("current_sprint");
    assert.ok(sid);
    const decisions = store.events({ sprintId: sid, limit: 100_000 })
      .filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    assert.ok(decisions.length > 0);
    const latest = decisions[decisions.length - 1];
    const outcome = latest.payload?.result?.outcome ?? latest.payload?.request_echo?.outcome;
    assert.equal(outcome, "REJECT", "the latest decision in this test sprint should be REJECT");
    // The gate logic would fire rejectBlock when outcome === "REJECT"
    const rejectBlock = outcome === "REJECT" ? `sprint ${sid} has a REJECT decision (event ${latest.id})` : null;
    assert.ok(rejectBlock !== null, "gate should produce a rejectBlock message");
    assert.ok(rejectBlock.includes("REJECT"));
  });

  it("REJECT-then-PROCEED: latest PROCEED supersedes REJECT in gate check", async () => {
    // Simulate recording a REJECT followed by a PROCEED in the same sprint.
    // The gate reads decisions[decisions.length - 1] — it should see PROCEED, not REJECT.
    await store.runActionAsync({
      key: "dec-supersede-reject", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-supersede-reject",
      execute: async () => ({ result: { recorded: true, outcome: "REJECT" }, request_echo: { outcome: "REJECT" }, evidence: [] }),
    });
    await store.runActionAsync({
      key: "dec-supersede-proceed", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-supersede-proceed",
      execute: async () => ({ result: { recorded: true, outcome: "PROCEED" }, request_echo: { outcome: "PROCEED" }, evidence: [] }),
    });
    // Simulate the gate.js check: latest decision determines the block
    const sid = store.getMeta("current_sprint");
    const decisions = store.events({ sprintId: sid, limit: 100_000 })
      .filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    const latest = decisions[decisions.length - 1];
    const outcome = latest.payload?.result?.outcome ?? latest.payload?.request_echo?.outcome;
    const rejectBlock = outcome === "REJECT" ? `blocked` : null;
    assert.equal(outcome, "PROCEED", "latest decision should be PROCEED after supersede");
    assert.equal(rejectBlock, null, "gate should NOT fire when latest decision is PROCEED");
  });

  it("idempotency: replaying a REJECT decision returns same result", async () => {
    const r1 = await store.runActionAsync({
      key: "dec-replay-reject", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-dec-replay",
      execute: async () => ({ result: { recorded: true, outcome: "REJECT" }, request_echo: {}, evidence: [] }),
    });
    const r2 = await store.runActionAsync({
      key: "dec-replay-reject", action: "record_decision", request: {}, mode: "simulated", sprintId: "sprint-dec-test",
      claimedAgent: "decision", correlation: "corr-dec-replay",
      execute: async () => { throw new Error("execute should not run on replay"); },
    });
    assert.equal(r1.result.outcome, r2.result.outcome);
    assert.equal(r2.replayed, true);
  });
});
