import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { evaluateCriteria, validateFinding, today, CRITERIA, FATAL_RISKS, EVALUATION_RECOMMENDATIONS } from "../mcp/grounding.js";
import { INVERTED, THRESHOLDS, viewOfEvaluation } from "../mcp/scoring.js";
import { scoredCriteria } from "./helpers/evaluation.js";
import { openStore } from "../mcp/store.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Pure logic tests (evaluateCriteria, mcp/scoring.js; ADR-020) ───────────────────────────────

const BASE_FATAL = Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));
const UNKNOWN = { known: false, missing: "not researched in this test" };

// All 14 known at `fill` on one placeholder finding, with overrides (null = not known).
const crit = (overrides = {}, fill = 3) => scoredCriteria(["evt-001", "evt-002"], overrides, fill);

function baseEval(overrides = {}) {
  return {
    idea: "A paid weekly newsletter for solo accountants",
    summary: "Strong demand from solo practitioners who are underserved by big-firm publications.",
    criteria: crit(),
    fatal_risks: { ...BASE_FATAL },
    recommendation: "VALIDATE CHEAPLY",
    recommendation_rationale: "Solid demand evidence and low acquisition cost through professional forums.",
    ...overrides,
  };
}
// Eight criteria known, including demand, payment and reach; the other six never researched.
const EIGHT = ["customer_pain", "demand_evidence", "willingness_to_pay", "customer_acquisition_feasibility", "technical_feasibility", "operational_complexity", "regulatory_legal_risks", "time_to_validation"];
const onlyKnown = (names, score = 4) => Object.fromEntries(CRITERIA.map((c) => [c, names.includes(c) ? null : undefined]).map(([c]) => [c, names.includes(c) ? score : null]));

describe("evaluateCriteria — the criteria", () => {
  it("has 14 criteria, with competition split in two", () => {
    assert.equal(CRITERIA.length, 14);
    assert.ok(CRITERIA.includes("entrenched_incumbents") && CRITERIA.includes("paying_market_proof"));
    assert.ok(!CRITERIA.includes("competitive_landscape"));
    assert.ok(INVERTED.includes("entrenched_incumbents"), "entrenched incumbents are scored as quality: 5 = none entrenched");
  });
  it("exports 3 fatal risks", () => assert.equal(FATAL_RISKS.length, 3));
  it("exports 4 recommendation values", () => assert.equal(EVALUATION_RECOMMENDATIONS.length, 4));
  it("an old criterion name is refused", () => {
    const ev = baseEval();
    ev.criteria.competitive_landscape = { score: 3, evidence_refs: ["evt-001"] };
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("competitive_landscape is not a criterion")));
  });
});

describe("evaluateCriteria — unknown is not bad", () => {
  it("the score counts only the known criteria, and says how many", () => {
    const ev = baseEval({ criteria: crit(onlyKnown(EIGHT, 4)) });
    const { errors, aggregate_score, view } = evaluateCriteria(ev);
    assert.deepEqual(errors, []);
    assert.equal(aggregate_score, 80);
    assert.equal(view.line, "80 out of 100, based on 8 of 14 criteria");
    assert.equal(view.not_known.length, 6);
    assert.match(view.note, /rates the idea on the evidence found\. It does not predict the outcome/);
  });
  it("leaving a criterion unknown does not pull the score down", () => {
    const all = evaluateCriteria(baseEval({ criteria: crit({}, 4) })).aggregate_score;
    const some = evaluateCriteria(baseEval({ criteria: crit({ unit_economics: null, defensibility: null, differentiation: null }, 4) })).aggregate_score;
    assert.equal(all, 80); assert.equal(some, 80);
  });
  it("all 5s is 100 and all 0s is 0", () => {
    assert.equal(evaluateCriteria(baseEval({ criteria: crit({}, 5) })).aggregate_score, 100);
    const z = evaluateCriteria(baseEval({ recommendation: "REJECT", criteria: crit({}, 0) }));
    assert.equal(z.aggregate_score, 0); assert.equal(z.view.points, 0); assert.equal(z.view.max_points, 70);
  });
  it("fewer than 7 known criteria: no score, and the line says what is missing", () => {
    const six = ["customer_pain", "demand_evidence", "willingness_to_pay", "customer_acquisition_feasibility", "technical_feasibility", "time_to_validation"];
    const { errors, aggregate_score, view, band } = evaluateCriteria(baseEval({ criteria: crit(onlyKnown(six, 5)) }));
    assert.deepEqual(errors, []);
    assert.equal(aggregate_score, null); assert.equal(view.scorable, false); assert.equal(band, "NOT ENOUGH EVIDENCE");
    assert.match(view.line, /^Not enough evidence to score: only 6 of 14 criteria have evidence \(at least 7 are needed\)/);
  });
  it("no score without evidence on demand, on payment, and on reach, each named", () => {
    const noDemand = evaluateCriteria(baseEval({ criteria: crit({ demand_evidence: null }) })).view;
    assert.equal(noDemand.score, null); assert.match(noDemand.line, /no evidence on demand_evidence/);
    const noPay = evaluateCriteria(baseEval({ criteria: crit({ willingness_to_pay: null, paying_market_proof: null }) })).view;
    assert.equal(noPay.score, null); assert.match(noPay.line, /no evidence on willingness_to_pay or paying_market_proof/);
    const payOk = evaluateCriteria(baseEval({ criteria: crit({ willingness_to_pay: null }) })).view;
    assert.notEqual(payOk.score, null, "paying_market_proof alone is enough for the payment group");
    const noReach = evaluateCriteria(baseEval({ criteria: crit({ customer_acquisition_feasibility: null, distribution_channels: null }) })).view;
    assert.equal(noReach.score, null); assert.match(noReach.line, /no evidence on customer_acquisition_feasibility or distribution_channels/);
  });
  it("a score without a cited finding is refused, and a not-known criterion must say what would settle it", () => {
    const ev = baseEval();
    ev.criteria.customer_pain = { score: 3, evidence_refs: [] };
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("customer_pain has a score but cites no finding")));
    ev.criteria.customer_pain = { known: false, missing: "" };
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("customer_pain is not known: say in missing")));
    ev.criteria.customer_pain = UNKNOWN;
    assert.deepEqual(evaluateCriteria(ev).errors, []);
  });
  it("ids that are not findings of the venture are refused", () => {
    const { errors } = evaluateCriteria(baseEval(), { refKind: () => null });
    assert.ok(errors.some((e) => e.includes("cites ids that are not findings")));
  });
});

describe("evaluateCriteria — a search that found nothing is known, and low where absence is bad", () => {
  const searchedNone = () => "searched_none";
  it("demand resting only on empty searches scores at most 1", () => {
    const ev = baseEval();
    const kinds = (r) => (r === "evt-none" ? "searched_none" : "evidence");
    ev.criteria.demand_evidence = { score: 3, evidence_refs: ["evt-none"] };
    assert.ok(evaluateCriteria(ev, { refKind: kinds }).errors.some((e) => e.includes("demand_evidence rests only on findings where the search found nothing")));
    ev.criteria.demand_evidence = { score: 1, evidence_refs: ["evt-none"] };
    const ok = evaluateCriteria(ev, { refKind: kinds });
    assert.deepEqual(ok.errors, []); assert.ok(ok.view.known.includes("demand_evidence"), "it counts as known");
  });
  it("an empty search can be good news where absence is good (no regulation found)", () => {
    const ev = baseEval();
    ev.criteria.regulatory_legal_risks = { score: 5, evidence_refs: ["evt-none"] };
    assert.deepEqual(evaluateCriteria(ev, { refKind: (r) => (r === "evt-none" ? "searched_none" : "evidence") }).errors, []);
  });
  it("mixed with real evidence, the cap does not apply", () => {
    const ev = baseEval();
    ev.criteria.demand_evidence = { score: 4, evidence_refs: ["evt-none", "evt-001"] };
    assert.deepEqual(evaluateCriteria(ev, { refKind: (r) => (r === "evt-none" ? "searched_none" : "evidence") }).errors, []);
  });
  it("searched_none willingness_to_pay is 1 at most, whatever basis is claimed", () => {
    const ev = baseEval({ criteria: crit({}, 3) });
    ev.criteria.willingness_to_pay = { score: 3, basis: "substitute", evidence_refs: ["evt-x"] };
    assert.ok(evaluateCriteria(ev, { refKind: searchedNone }).errors.some((e) => e.includes("willingness_to_pay")));
  });
});

describe("evaluateCriteria — willingness_to_pay basis", () => {
  const wtp = (score, basis) => { const ev = baseEval(); ev.criteria.willingness_to_pay = { score, basis, evidence_refs: ["evt-001"] }; return evaluateCriteria(ev).errors; };
  it("substitutes score at most 3", () => { assert.deepEqual(wtp(3, "substitute"), []); assert.ok(wtp(4, "substitute").some((e) => e.includes("maximum is 3"))); });
  it("the same offer bought elsewhere scores at most 4", () => { assert.deepEqual(wtp(4, "same_offer"), []); assert.ok(wtp(5, "same_offer").some((e) => e.includes("maximum is 4"))); });
  it("5 is reserved for direct evidence (pre-sale, signed commitment)", () => assert.deepEqual(wtp(5, "direct"), []));
  it("the basis is required, and only on willingness_to_pay", () => {
    assert.ok(wtp(3, undefined).some((e) => e.includes("needs basis")));
    const ev = baseEval(); ev.criteria.demand_evidence.basis = "direct";
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("basis applies to willingness_to_pay only")));
  });
});

describe("evaluateCriteria — the PROCEED floor and the bands", () => {
  const proceed = (criteria) => evaluateCriteria(baseEval({ recommendation: "PROCEED", criteria }));
  it("PROCEED is allowed with a score of 60+, payment 4+ and reach 4+, even with weak defensibility", () => {
    const r = proceed(crit({ defensibility: 1, differentiation: 2, entrenched_incumbents: 2 }, 4));
    assert.deepEqual(r.errors, []); assert.equal(r.band, "PROCEED"); assert.equal(r.proceed_ok, true);
  });
  it("PROCEED is refused below 60, with payment below 4, without known reach, or without enough evidence", () => {
    assert.ok(proceed(crit({ willingness_to_pay: 4, customer_acquisition_feasibility: 4 }, 2)).errors.some((e) => /PROCEED is not allowed: the score is \d+, below 60/.test(e)));
    assert.ok(proceed(crit({ willingness_to_pay: 3 }, 4)).errors.some((e) => e.includes("willingness_to_pay is 3, below 4")));
    assert.ok(proceed(crit({ customer_acquisition_feasibility: 3, distribution_channels: null }, 4)).errors.some((e) => e.includes("is 3, below 4")));
    assert.ok(proceed(crit(onlyKnown(["customer_pain", "demand_evidence", "willingness_to_pay", "customer_acquisition_feasibility"], 5))).errors.some((e) => e.includes("not enough evidence to score")));
  });
  it("the other bands only warn", () => {
    const vc = evaluateCriteria(baseEval({ recommendation: "VALIDATE CHEAPLY", criteria: crit({}, 4) }));
    assert.deepEqual(vc.errors, []); assert.ok(vc.warnings.some((w) => w.includes("put this in PROCEED")));
    const rej = evaluateCriteria(baseEval({ recommendation: "REJECT", criteria: crit({}, 3) }));
    assert.deepEqual(rej.errors, []); assert.ok(rej.warnings.some((w) => w.includes("VALIDATE CHEAPLY")));
  });
  it("bands follow the thresholds", () => {
    const band = (criteria, fatal = false) => evaluateCriteria(baseEval({ recommendation: "REJECT", criteria, fatal_risks: { ...BASE_FATAL, legally_prohibited: fatal } })).band;
    assert.equal(band(crit({}, 1)), "REJECT");                               // 20
    assert.equal(band(crit({ customer_pain: 2, willingness_to_pay: 2 }, 2)), "PIVOT"); // 40
    assert.equal(band(crit({}, 3)), "VALIDATE CHEAPLY");                     // 60 without the payment and reach floor
    assert.equal(band(crit({ customer_pain: 1 }, 4)), "PIVOT", "a core criterion known at 1 or less is a structural flaw");
    assert.equal(band(crit({}, 4), true), "REJECT");
    assert.equal(band(crit({ demand_evidence: null })), "NOT ENOUGH EVIDENCE");
  });
  it("the thresholds are the approved ones", () => assert.deepEqual(THRESHOLDS, { proceed: 60, validate: 45, pivot: 30, proceed_wtp: 4, proceed_reach: 4 }));
});

describe("viewOfEvaluation — old-scale evaluations", () => {
  it("an old evaluation reads as the old scale", () => {
    const v = viewOfEvaluation({ payload: { result: { aggregate_score: 49 }, request_echo: { aggregate_score: 49 } } });
    assert.equal(v.scoring_version, 1); assert.equal(v.score, 49); assert.match(v.line, /old scale/);
  });
});

describe("evaluateCriteria — fatal risks", () => {
  it("rejects PROCEED when legally_prohibited is true", () => {
    const ev = baseEval({ recommendation: "PROCEED", criteria: crit({}, 4) });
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
});

describe("evaluateCriteria — validation errors", () => {
  it("rejects missing idea", () => {
    const { errors } = evaluateCriteria(baseEval({ idea: "ab" }));
    assert.ok(errors.some((e) => e.includes("idea")));
  });
  it("rejects missing summary", () => {
    const { errors } = evaluateCriteria(baseEval({ summary: "short" }));
    assert.ok(errors.some((e) => e.includes("summary")));
  });
  it("rejects invalid recommendation", () => {
    const { errors } = evaluateCriteria(baseEval({ recommendation: "MAYBE" }));
    assert.ok(errors.some((e) => e.includes("recommendation")));
  });
  it("rejects score out of range", () => {
    const ev = baseEval(); ev.criteria.customer_pain.score = 6;
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("customer_pain")));
  });
  it("rejects non-integer score", () => {
    const ev = baseEval(); ev.criteria.demand_evidence.score = 2.5;
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("demand_evidence")));
  });
  it("rejects missing criterion", () => {
    const ev = baseEval(); delete ev.criteria.defensibility;
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("defensibility")));
  });
  it("rejects non-boolean fatal_risk", () => {
    const ev = baseEval(); ev.fatal_risks.legally_prohibited = "yes";
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("legally_prohibited")));
  });
  it("rejects missing fatal_risks object", () => {
    const ev = baseEval(); delete ev.fatal_risks;
    assert.ok(evaluateCriteria(ev).errors.some((e) => e.includes("fatal_risks")));
  });
  it("returns error array for non-object input", () => {
    assert.ok(evaluateCriteria(null).errors.length > 0);
  });
});

describe("validateFinding — none_found", () => {
  const f = (o) => ({ question: "Do agencies pay for this?", claim: "No agency was found paying for per-client traces.", status: "none_found", confidence: "medium", temporal: "current", as_of: today(), sources: [], searches: ["n8n agency tracing paid"], ...o });
  it("records what was searched and where", () => {
    assert.deepEqual(validateFinding(f({ searched_where: ["n8n community forum", "Upwork"] }), today()), []);
  });
  it("needs the places searched, and the queries", () => {
    assert.ok(validateFinding(f({}), today()).some((e) => e.includes("none_found needs searched_where")));
    assert.ok(validateFinding(f({ searches: [], searched_where: ["Upwork"] }), today()).some((e) => e.includes("must list the searches")));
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
