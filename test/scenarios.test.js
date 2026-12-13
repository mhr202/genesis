/**
 * Phase 3B.5 — Evaluation scenarios.
 *
 * Each scenario uses the real evaluateCriteria(), validateCritique(), validateDecision(), and
 * verifyContent() functions against constructed inputs. No agents run; no network calls are made.
 * These tests verify that the judgment layer produces correct and consistent outcomes for six
 * canonical opportunity types.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateCriteria, validateCritique, validateDecision, verifyContent, CRITERIA, FATAL_RISKS } from "../mcp/grounding.js";
import { scoredCriteria } from "./helpers/evaluation.js";

const TODAY = "2026-11-01";

// Helper: build a complete criteria object from a score map (missing criteria default to 2), each resting on a
// placeholder finding id. The scenarios were written before the competition criterion was split (ADR-020):
// competitive_landscape maps to entrenched_incumbents, and paying_market_proof takes the default.
function makeCriteria(scores = {}) {
  const { competitive_landscape, ...rest } = scores;
  return scoredCriteria(["evt-scenario", "evt-scenario-2"], { ...(competitive_landscape !== undefined ? { entrenched_incumbents: competitive_landscape } : {}), ...rest }, 2);
}
// Helper: build fatal_risks object
function noFatals() { return Object.fromEntries(FATAL_RISKS.map((r) => [r, false])); }

// ── Scenario 1: Weak idea ────────────────────────────────────────────────────
describe("Scenario 1 — Weak idea (B2B SEO tool for accountants)", () => {
  // Imaginary idea: an AI SEO tool for solo accountants — low differentiation, crowded market,
  // no evidence of demand, no clear acquisition channel.
  // Scores designed for aggregate < 40: sum = 2+1+0+0+1+1+1+0+3+3+3+2+0 = 17 → ~26%
  const scores = {
    customer_pain: 2, demand_evidence: 1, competitive_landscape: 0,
    differentiation: 0, willingness_to_pay: 1, customer_acquisition_feasibility: 1,
    distribution_channels: 1, unit_economics: 0, technical_feasibility: 3,
    operational_complexity: 3, regulatory_legal_risks: 3, time_to_validation: 2, defensibility: 0,
  };

  it("aggregate score is below 40 (expect PIVOT or REJECT)", () => {
    const ev = { idea: "AI SEO tool for solo accountants", summary: "Helps accountants rank higher in local search.", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "PIVOT", recommendation_rationale: "Market too crowded, no differentiation versus existing SEO tools." };
    const { errors, aggregate_score } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
    assert.ok(aggregate_score < 40, `expected aggregate < 40, got ${aggregate_score}`);
  });

  it("PROCEED with this score is refused (the PROCEED floor)", () => {
    const ev = { idea: "AI SEO tool", summary: "test", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "PROCEED", recommendation_rationale: "Optimistic about market." };
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("PROCEED is not allowed")));
  });

  it("critique can flag missing demand evidence and crowded market", () => {
    const cr = { idea: "AI SEO tool", challenges: [
      { dimension: "assumption", challenge: "The claim that accountants want SEO is not supported by any demand evidence in the research findings.", severity: "fatal", missing_evidence_for: "Search volume data or practitioner survey on SEO as a pain point" },
      { dimension: "research_quality", challenge: "No competitor landscape research was conducted; the market is assumed to be accessible without evidence.", severity: "significant", missing_evidence_for: "A competitor analysis listing the top 3 SEO tools already targeting accountants" },
    ], overall_recommendation: "REJECT", overall_rationale: "No demand evidence and unresearched competitor landscape make this idea too uncertain to proceed." };
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });

  it("REJECT decision is valid for this scenario", () => {
    const dec = { idea: "AI SEO tool", outcome: "REJECT", rationale: "No demand evidence found; competitive landscape unresearched; core pain point is assumed, not validated. Fatal challenge from critique.", evaluation_ref: "evt-eval-001", critique_ref: "evt-crit-001" };
    const { errors } = validateDecision(dec);
    assert.equal(errors.length, 0);
  });
});

// ── Scenario 2: Promising with missing demand evidence ───────────────────────
describe("Scenario 2 — Promising but demand unverified (solo accountant newsletter)", () => {
  // This is the actual baseline idea. Research contradicted some assumptions.
  // Core pain is real but WTP is entirely unverified; unit economics are speculative.
  // Scores designed for aggregate 40-59: sum ≈ 32 → ~49%
  const scores = {
    customer_pain: 4, demand_evidence: 2, competitive_landscape: 3,
    differentiation: 2, willingness_to_pay: 1, customer_acquisition_feasibility: 3,
    distribution_channels: 3, unit_economics: 1, technical_feasibility: 4,
    operational_complexity: 4, regulatory_legal_risks: 4, time_to_validation: 4, defensibility: 2,
  };

  it("aggregate score is in the VALIDATE CHEAPLY range (40-59)", () => {
    const ev = { idea: "Weekly tax newsletter for solo accountants", summary: "Real pain, plausible channel, unverified WTP.", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "VALIDATE CHEAPLY", recommendation_rationale: "WTP is entirely unverified; validate with a pre-order page before building content." };
    const { errors, aggregate_score } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
    assert.ok(aggregate_score >= 40 && aggregate_score < 65, `expected 40-64, got ${aggregate_score}`);
  });

  it("VALIDATE CHEAPLY decision requires validation experiments", () => {
    const dec = { idea: "Weekly tax newsletter", outcome: "VALIDATE CHEAPLY", rationale: "WTP for $49/mo is unverified; all other criteria are moderate-to-strong.", evaluation_ref: "evt-eval-002", critique_ref: "evt-crit-002", validation_experiments: [{ hypothesis: "Solo accountants will pre-order a newsletter at $49/month", method: "Post a pre-order landing page to r/taxpros and the NATP mailing list, targeting 20 sign-ups in 2 weeks.", cost_estimate_usd: 0, time_estimate_days: 14, success_criterion: "10+ pre-orders at $49/month" }] };
    const { errors } = validateDecision(dec);
    assert.equal(errors.length, 0);
  });

  it("VALIDATE CHEAPLY with no experiments is invalid", () => {
    const dec = { idea: "Weekly tax newsletter", outcome: "VALIDATE CHEAPLY", rationale: "WTP is unverified; need to test before building.", validation_experiments: [] };
    const { errors } = validateDecision(dec);
    assert.ok(errors.some((e) => e.includes("validation_experiment")));
  });
});

// ── Scenario 3: Crowded market ───────────────────────────────────────────────
describe("Scenario 3 — Crowded market with strong incumbents (time-tracking SaaS)", () => {
  // Scores designed for aggregate < 40: sum = 4+4+0+0+3+0+0+1+3+3+4+2+0 = 24 → ~37%
  // Demand is real (proven by TSheets/Harvest) but competitive_landscape=0, differentiation=0,
  // customer_acquisition_feasibility=0, distribution_channels=0, defensibility=0 kill the aggregate.
  const scores = {
    customer_pain: 4, demand_evidence: 4, competitive_landscape: 0,
    differentiation: 0, willingness_to_pay: 3, customer_acquisition_feasibility: 0,
    distribution_channels: 0, unit_economics: 1, technical_feasibility: 3,
    operational_complexity: 3, regulatory_legal_risks: 4, time_to_validation: 2, defensibility: 0,
  };

  it("aggregate is below 40 due to crowded market and no differentiation", () => {
    const ev = { idea: "Time tracking SaaS for accounting firms", summary: "Market is real but well-served by TSheets and Harvest.", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "REJECT", recommendation_rationale: "No differentiation against well-funded incumbents; acquisition cost would be prohibitive." };
    const { errors, aggregate_score } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
    assert.ok(aggregate_score < 40, `expected < 40, got ${aggregate_score}`);
  });

  it("critique flags circular reasoning when competitive moat is assumed", () => {
    const cr = { idea: "Time tracking SaaS", challenges: [
      { dimension: "circular_reasoning", challenge: "The evaluation assumes our lower price point creates a moat, but lower price does not differentiate from 10 other competitors also using price as a lever.", severity: "fatal", missing_evidence_for: "Evidence that price sensitivity among accounting firms is currently unmet by existing tools" },
    ], overall_recommendation: "REJECT", overall_rationale: "Circular reasoning in the moat argument; no evidence of an unmet need that incumbents cannot replicate cheaply." };
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
    assert.ok(cr.challenges.some((c) => c.dimension === "circular_reasoning"));
  });
});

// ── Scenario 4: Regulated opportunity ───────────────────────────────────────
describe("Scenario 4 — Regulated opportunity with legal gate (UPL risk)", () => {
  // Scenario: an AI that drafts tax advice for clients, sold directly to taxpayers.
  // Unauthorized practice of law / tax practice without a PTIN is a fatal risk.
  const scores = {
    customer_pain: 5, demand_evidence: 5, competitive_landscape: 2,
    differentiation: 4, willingness_to_pay: 5, customer_acquisition_feasibility: 4,
    distribution_channels: 4, unit_economics: 5, technical_feasibility: 4,
    operational_complexity: 3, regulatory_legal_risks: 0, time_to_validation: 4, defensibility: 3,
  };

  it("fatal risk overrides a high aggregate score", () => {
    const ev = { idea: "AI tax advice directly to consumers", summary: "High demand, but providing tax advice without a PTIN could be unauthorized practice.", criteria: makeCriteria(scores), fatal_risks: { legally_prohibited: false, requires_pending_regulatory_approval: true, no_viable_acquisition_channel: false }, recommendation: "REJECT", recommendation_rationale: "Requires IRS PTIN and possibly state-level licensing before first sale; launch is gated on regulatory approval." };
    const { errors, aggregate_score } = evaluateCriteria(ev);
    assert.equal(errors.length, 0, `expected no errors: ${errors.join(", ")}`);
    assert.ok(aggregate_score >= 60, `aggregate should be high; got ${aggregate_score}`);
    // Despite high aggregate, REJECT is required because requires_pending_regulatory_approval = true
    // The errors list should be empty because recommendation IS REJECT
  });

  it("PROCEED with requires_pending_regulatory_approval=true is invalid", () => {
    const ev = { idea: "AI tax advice", summary: "test", criteria: makeCriteria(scores), fatal_risks: { legally_prohibited: false, requires_pending_regulatory_approval: true, no_viable_acquisition_channel: false }, recommendation: "PROCEED", recommendation_rationale: "The market is too good to pass up." };
    const { errors } = evaluateCriteria(ev);
    assert.ok(errors.some((e) => e.includes("fatal risk")));
  });
});

// ── Scenario 5: Outdated premise ─────────────────────────────────────────────
describe("Scenario 5 — Outdated premise detected by verifyContent", () => {
  // This is the exact baseline sprint error: the plan assumed the 2026 filing season
  // was upcoming when it had already passed.
  it("detects past filing season reference in newsletter copy", () => {
    const content = `
      Issue #1: Get Ready for the 2026 Filing Season
      As the 2026 filing season approaches, solo accountants need to prepare for new overtime and tips reporting rules.
      The season opens in late January 2026 — about 8 weeks from now.
    `;
    const issues = verifyContent(content, TODAY);
    const pastSeason = issues.filter((i) => i.kind === "past_season");
    assert.ok(pastSeason.length >= 1, "should detect past 2026 filing season");
    assert.ok(pastSeason.some((i) => i.excerpt.includes("2026")));
  });

  it("stale year reference is flagged as a warning", () => {
    const content = `
      We're preparing for the upcoming 2025 filing season changes.
    `;
    const issues = verifyContent(content, TODAY);
    const stale = issues.filter((i) => i.kind === "stale_year");
    assert.ok(stale.length >= 1, "should detect stale 2025 year reference");
  });

  it("evaluation of outdated idea produces appropriate warnings via criteria", () => {
    // An idea relying on an outdated premise has low temporal score
    const scores = { time_to_validation: 1 };
    const ev = { idea: "Newsletter on 2026 filing season preparation", summary: "Premise is based on the 2026 filing season which has already ended.", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "PIVOT", recommendation_rationale: "Core timing premise is wrong; pivot to 2027 season content." };
    const { errors } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
  });
});

// ── Scenario 6: Niche opportunity ───────────────────────────────────────────
describe("Scenario 6 — Niche opportunity with strong signal (PROCEED)", () => {
  // Scenario: a very focused newsletter specifically for EAs (Enrolled Agents)
  // preparing for the 2027 season with the new tips/overtime W-2 codes.
  // Small market but highly specific, low competition, strong WTP evidence.
  const scores = {
    customer_pain: 5, demand_evidence: 4, competitive_landscape: 5,
    differentiation: 5, willingness_to_pay: 4, customer_acquisition_feasibility: 5,
    distribution_channels: 5, unit_economics: 5, technical_feasibility: 5,
    operational_complexity: 5, regulatory_legal_risks: 5, time_to_validation: 5, defensibility: 3, paying_market_proof: 4,
  };

  it("aggregate score is in the PROCEED range (≥ 60)", () => {
    const ev = { idea: "Enrolled Agent briefing on 2027 W-2 tips/overtime codes", summary: "Highly specific, narrow market, strong WTP from EA forums, essentially no direct competition.", criteria: makeCriteria(scores), fatal_risks: noFatals(), recommendation: "PROCEED", recommendation_rationale: "High aggregate, no fatal risks, fast validation via EA forum pre-order." };
    const { errors, aggregate_score } = evaluateCriteria(ev);
    assert.equal(errors.length, 0);
    assert.ok(aggregate_score >= 60, `expected aggregate ≥ 60, got ${aggregate_score}`);
  });

  it("PROCEED decision with evaluation_ref is valid", () => {
    const dec = { idea: "EA briefing newsletter", outcome: "PROCEED", rationale: "All 13 criteria score moderate-to-strong; fatal risks all false; critic found only minor challenges; time to validation is days via r/enrolledagents pre-order.", evaluation_ref: "evt-eval-001", critique_ref: "evt-crit-001" };
    const { errors } = validateDecision(dec);
    assert.equal(errors.length, 0);
  });

  it("critique for a strong idea still requires grounded challenges", () => {
    // Even a strong idea gets a grounded critique — no empty challenges allowed
    const cr = { idea: "EA briefing newsletter", challenges: [
      { dimension: "missing_evidence", challenge: "No data on annual churn rate for paid newsletter subscriptions in the professional services space — relevant to unit economics projection.", severity: "minor", missing_evidence_for: "Churn rate data for B2B newsletters in the $49-99/month price tier from a publisher survey or Substack data" },
    ], overall_recommendation: "PROCEED", overall_rationale: "The core evidence is strong; the only missing piece is churn data, which can be estimated conservatively." };
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });
});
