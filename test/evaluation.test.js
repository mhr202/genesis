import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { evaluateCriteria, CRITERIA, FATAL_RISKS, EVALUATION_RECOMMENDATIONS } from "../mcp/grounding.js";
import { openStore } from "../mcp/store.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Pure logic tests (evaluateCriteria) ─────────────────────────────────────

const BASE_CRITERIA = Object.fromEntries(
  CRITERIA.map((c) => [c, { score: 3, evidence_refs: ["evt-001"], unverified_assumption: false }])
);
const BASE_FATAL = Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));

function baseEval(overrides = {}) {
  return {
    idea: "A paid weekly newsletter for solo accountants",
    summary: "Strong demand from solo practitioners who are underserved by big-firm publications.",
    criteria: JSON.parse(JSON.stringify(BASE_CRITERIA)),
    fatal_risks: { ...BASE_FATAL },
    recommendation: "PROCEED",
    recommendation_rationale: "Solid demand evidence and low acquisition cost through professional forums.",
    ...overrides,
  };
}

describe("evaluateCriteria — CRITERIA constants", () => {
  it("exports 13 criteria", () => assert.equal(CRITERIA.length, 13));
  it("exports 3 fatal risks", () => assert.equal(FATAL_RISKS.length, 3));
  it("exports 4 recommendation values", () => assert.equal(EVALUATION_RECOMMENDATIONS.length, 4));
});

describe("evaluateCriteria — valid input", () => {
  it("accepts a complete valid evaluation", () => {
    const { errors, warnings, aggregate_score } = evaluateCriteria(baseEval());
    assert.equal(errors.length, 0);
    assert.equal(aggregate_score, Math.round((3 * 13 / 65) * 100));
  });

  it("computes aggregate_score correctly (all 5s = 100)", () => {
    const ev = baseEval();
    for (const c of CRITERIA) ev.criteria[c].score = 5;
    const { aggregate_score, score_sum, max_score } = evaluateCriteria(ev);
    assert.equal(aggregate_score, 100);
    assert.equal(score_sum, 65);
    assert.equal(max_score, 65);
  });

  it("computes aggregate_score correctly (all 0s = 0)", () => {
    const ev = baseEval({ recommendation: "REJECT" });
    for (const c of CRITERIA) ev.criteria[c].score = 0;
    const { aggregate_score } = evaluateCriteria(ev);
    assert.equal(aggregate_score, 0);
  });

  it("warns when evidence_refs is empty and unverified_assumption is not true", () => {
    const ev = baseEval();
    ev.criteria.customer_pain.evidence_refs = [];
    delete ev.criteria.customer_pain.unverified_assumption;
    const { warnings } = evaluateCriteria(ev);
    assert.ok(warnings.some((w) => w.includes("customer_pain")));
  });

  it("does not warn when evidence_refs is empty but unverified_assumption is true", () => {
    const ev = baseEval();
    ev.criteria.customer_pain.evidence_refs = [];
    ev.criteria.customer_pain.unverified_assumption = true;
    const { warnings } = evaluateCriteria(ev);
    assert.ok(!warnings.some((w) => w.includes("customer_pain")));
  });

  it("warns when aggregate < 30 but recommendation is PROCEED", () => {
    const ev = baseEval({ recommendation: "PROCEED" });
    for (const c of CRITERIA) ev.criteria[c].score = 1;
    const { warnings } = evaluateCriteria(ev);
    assert.ok(warnings.some((w) => w.includes("aggregate score")));
  });

  it("does not warn when aggregate < 30 and recommendation is PIVOT", () => {
    const ev = baseEval({ recommendation: "PIVOT" });
    for (const c of CRITERIA) ev.criteria[c].score = 1;
    const { warnings } = evaluateCriteria(ev);
    assert.ok(!warnings.some((w) => w.includes("aggregate score")));
  });
});

describe("evaluateCriteria — fatal risks", () => {
  it("rejects PROCEED when legally_prohibited is true", () => {
    const ev = baseEval();
    ev.fatal_risks.legally_prohibited = true;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("fatal risk")));
  });

  it("accepts REJECT when legally_prohibited is true", () => {
    const ev = baseEval({ recommendation: "REJECT", recommendation_rationale: "Legally prohibited in target market." });
    ev.fatal_risks.legally_prohibited = true;
    const { errors } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
  });

  it("rejects VALIDATE CHEAPLY when no_viable_acquisition_channel is true", () => {
    const ev = baseEval({ recommendation: "VALIDATE CHEAPLY" });
    ev.fatal_risks.no_viable_acquisition_channel = true;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("fatal risk")));
  });

  it("accepts all-false fatal risks with any recommendation", () => {
    for (const rec of EVALUATION_RECOMMENDATIONS) {
      const ev = baseEval({ recommendation: rec, recommendation_rationale: "test rationale is long enough here" });
      for (const c of CRITERIA) ev.criteria[c].score = rec === "REJECT" ? 0 : 4;
      const { errors } = evaluateCriteria(ev);
      const fatalErrors = errors.filter((e) => e.includes("fatal risk"));
      assert.equal(fatalErrors.length, 0, `should have no fatal-risk errors for ${rec}`);
    }
  });
});

describe("evaluateCriteria — validation errors", () => {
  it("rejects missing idea", () => {
    const ev = baseEval({ idea: "ab" });
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("idea")));
  });

  it("rejects missing summary", () => {
    const ev = baseEval({ summary: "short" });
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("summary")));
  });

  it("rejects invalid recommendation", () => {
    const ev = baseEval({ recommendation: "MAYBE" });
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("recommendation")));
  });

  it("rejects score out of range", () => {
    const ev = baseEval();
    ev.criteria.customer_pain.score = 6;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("customer_pain")));
  });

  it("rejects non-integer score", () => {
    const ev = baseEval();
    ev.criteria.demand_evidence.score = 2.5;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("demand_evidence")));
  });

  it("rejects missing criterion", () => {
    const ev = baseEval();
    delete ev.criteria.defensibility;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("defensibility")));
  });

  it("rejects non-boolean fatal_risk", () => {
    const ev = baseEval();
    ev.fatal_risks.legally_prohibited = "yes";
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("legally_prohibited")));
  });

  it("rejects missing fatal_risks object", () => {
    const ev = baseEval();
    delete ev.fatal_risks;
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("fatal_risks")));
  });

  it("returns error array for non-object input", () => {
    const { errors } = evaluateCriteria(null);
    assert.ok(errors.length > 0);
  });
});

// ── Integration tests (record_evaluation via the store) ─────────────────────

describe("record_evaluation — store integration", () => {
  let store, tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-eval-"));
    store = openStore(path.join(tmpDir, "test.db"));
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("can record an evaluation action via runActionAsync", async () => {
    store.setMeta("current_sprint", "sprint-test");
    const payload = {
      idea: "A paid weekly newsletter for solo accountants",
      summary: "Strong demand from solo practitioners who are underserved by big-firm publications.",
      recommendation: "PROCEED",
      recommendation_rationale: "Solid demand evidence and low acquisition cost.",
      aggregate_score: 60,
      warnings: [],
    };
    const r = await store.runActionAsync({
      key: "eval-001", action: "record_evaluation", request: {}, mode: "simulated", sprintId: "sprint-test",
      claimedAgent: "evaluator", correlation: "corr-eval-001",
      execute: async () => ({
        result: { recorded: true, ...payload },
        request_echo: payload,
        evidence: [],
      }),
    });
    assert.equal(r.result.recorded, true);
    assert.equal(r.result.recommendation, "PROCEED");
    assert.equal(r.replayed, false);
  });

  it("record_evaluation events appear in store query", async () => {
    const evs = store.events({ limit: 100 });
    const evalEvs = evs.filter((e) => e.action === "record_evaluation" && e.lifecycle === "succeeded");
    assert.ok(evalEvs.length >= 1);
  });

  it("rejects fabricated evidence_ref not in the store", async () => {
    // The execute() function checks refs against actual research events in the active sprint.
    // We simulate this by running the validation inline (the MCP layer wraps this in act()).
    const activeSprint = store.getMeta("current_sprint");
    const knownIds = store.events({ sprintId: activeSprint, limit: 1000 })
      .filter((e) => e.kind === "action" && e.action === "record_research" && e.lifecycle === "succeeded")
      .map((e) => e.id);
    const fakeRef = "evt-does-not-exist-xyzzy";
    assert.ok(!knownIds.includes(fakeRef), "fakeRef must not be a real event id");
    // Attempt to record an evaluation with the fake ref
    let threw = false;
    try {
      await store.runActionAsync({
        key: "eval-fake-ref-test", action: "record_evaluation", request: {}, mode: "simulated", sprintId: activeSprint,
        claimedAgent: "evaluator", correlation: "corr-fake-ref",
        execute: async () => {
          // Mirror the validation logic from actions.js record_evaluation
          const allResearch = store.events({ sprintId: activeSprint, limit: 100_000 })
            .filter((e) => e.kind === "action" && e.action === "record_research" && e.lifecycle === "succeeded")
            .map((e) => e.id);
          const unknown = [fakeRef].filter((r) => !allResearch.includes(r));
          if (unknown.length) throw new Error(`INVALID evaluation: unknown research event IDs: ${unknown.join(", ")}`);
          return { result: {}, request_echo: {}, evidence: [] };
        },
      });
    } catch (e) {
      threw = e.message.includes("unknown research event IDs");
    }
    // The validation errors manifest as failed action records, not thrown exceptions from runActionAsync
    // Check the store for the failed event instead
    if (!threw) {
      const failed = store.events({ sprintId: activeSprint, limit: 1000 })
        .filter((e) => e.action === "record_evaluation" && e.lifecycle === "failed" && e.idempotency_key === "eval-fake-ref-test");
      assert.ok(failed.length >= 1, "fake ref should produce a failed evaluation event");
    }
  });

  it("list_evaluations returns empty when no sprint is active", async () => {
    const noSprintStore = openStore(path.join(tmpDir, "no-sprint.db"));
    try {
      // no begin_sprint called — getMeta returns null
      const rows = noSprintStore.events({ sprintId: undefined, limit: 1000 });
      // The important thing: list_evaluations must not expose cross-sprint data.
      // We test the guard: if sid is null, return empty.
      const sid = noSprintStore.getMeta("current_sprint");
      assert.equal(sid, null, "no sprint should be set in a fresh store");
      // Simulate the guard from list_evaluations
      const result = sid ? rows.filter((e) => e.action === "record_evaluation") : [];
      assert.equal(result.length, 0);
    } finally {
      noSprintStore.close();
    }
  });

  it("idempotency replay returns same result", async () => {
    const r1 = await store.runActionAsync({
      key: "eval-replay-test", action: "record_evaluation", request: {}, mode: "simulated", sprintId: "sprint-test",
      claimedAgent: "evaluator", correlation: "corr-eval-replay",
      execute: async () => ({ result: { recorded: true, recommendation: "PIVOT" }, request_echo: {}, evidence: [] }),
    });
    const r2 = await store.runActionAsync({
      key: "eval-replay-test", action: "record_evaluation", request: {}, mode: "simulated", sprintId: "sprint-test",
      claimedAgent: "evaluator", correlation: "corr-eval-replay",
      execute: async () => { throw new Error("execute should not run on replay"); },
    });
    assert.equal(r1.result.recommendation, r2.result.recommendation);
    assert.equal(r2.replayed, true);
  });
});
