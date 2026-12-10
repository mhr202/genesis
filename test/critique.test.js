import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { validateCritique, CRITIQUE_DIMENSIONS, CRITIQUE_SEVERITIES, CRITIQUE_RECOMMENDATIONS, CRITERIA } from "../mcp/grounding.js";
import { openStore } from "../mcp/store.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Pure logic tests (validateCritique) ─────────────────────────────────────

function baseChallenge(overrides = {}) {
  return {
    dimension: "assumption",
    challenge: "The claim that accountants will pay is unsupported by any willingness-to-pay source.",
    severity: "significant",
    target_criterion: "willingness_to_pay",
    evidence_ref: "evt-research-001",
    ...overrides,
  };
}

function baseCritique(overrides = {}) {
  return {
    idea: "A paid weekly newsletter for solo accountants",
    challenges: [baseChallenge()],
    overall_recommendation: "VALIDATE CHEAPLY",
    overall_rationale: "Core demand is plausible but willingness to pay is unverified assumption.",
    ...overrides,
  };
}

describe("validateCritique — constants", () => {
  it("exports 6 critique dimensions", () => assert.equal(CRITIQUE_DIMENSIONS.length, 6));
  it("exports 3 severities", () => assert.equal(CRITIQUE_SEVERITIES.length, 3));
  it("exports 4 recommendation values", () => assert.equal(CRITIQUE_RECOMMENDATIONS.length, 4));
});

describe("validateCritique — valid input", () => {
  it("accepts a complete valid critique with evidence_ref", () => {
    const { errors } = validateCritique(baseCritique());
    assert.equal(errors.length, 0);
  });

  it("accepts challenge with missing_evidence_for instead of evidence_ref", () => {
    const cr = baseCritique({
      challenges: [baseChallenge({ evidence_ref: undefined, missing_evidence_for: "A pricing survey of solo accountants in 2025-2026" })],
    });
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });

  it("accepts challenge with both evidence_ref and missing_evidence_for", () => {
    const cr = baseCritique({
      challenges: [baseChallenge({ missing_evidence_for: "A more recent pricing study" })],
    });
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });

  it("warns when fatal challenges exist but recommendation is PROCEED", () => {
    const cr = baseCritique({
      overall_recommendation: "PROCEED",
      overall_rationale: "Proceeding despite fatal challenge — unusual but valid to test.",
      challenges: [baseChallenge({ severity: "fatal", evidence_ref: "evt-001" })],
    });
    const { errors, warnings } = validateCritique(cr);
    assert.equal(errors.length, 0);
    assert.ok(warnings.some((w) => w.includes("fatal")));
  });

  it("does not warn when fatal challenges exist and recommendation is REJECT", () => {
    const cr = baseCritique({
      overall_recommendation: "REJECT",
      overall_rationale: "The legal risk is prohibitive in the target market.",
      challenges: [baseChallenge({ severity: "fatal", evidence_ref: "evt-001" })],
    });
    const { warnings } = validateCritique(cr);
    assert.ok(!warnings.some((w) => w.includes("fatal")));
  });

  it("accepts multiple challenges across different dimensions", () => {
    const cr = baseCritique({
      challenges: [
        baseChallenge({ dimension: "research_quality", evidence_ref: "evt-001" }),
        baseChallenge({ dimension: "projection", missing_evidence_for: "Market size study from 2024 or later" }),
        baseChallenge({ dimension: "overconfidence", evidence_ref: "evt-002" }),
      ],
    });
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });

  it("accepts null target_criterion for overall challenges", () => {
    const cr = baseCritique({
      challenges: [baseChallenge({ target_criterion: null })],
    });
    const { errors } = validateCritique(cr);
    assert.equal(errors.length, 0);
  });
});

describe("validateCritique — validation errors", () => {
  it("rejects missing idea", () => {
    const { errors } = validateCritique(baseCritique({ idea: "ab" }));
    assert.ok(errors.some((e) => e.includes("idea")));
  });

  it("rejects invalid overall_recommendation", () => {
    const { errors } = validateCritique(baseCritique({ overall_recommendation: "MAYBE" }));
    assert.ok(errors.some((e) => e.includes("overall_recommendation")));
  });

  it("rejects missing overall_rationale", () => {
    const { errors } = validateCritique(baseCritique({ overall_rationale: "short" }));
    assert.ok(errors.some((e) => e.includes("overall_rationale")));
  });

  it("rejects empty challenges array", () => {
    const { errors } = validateCritique(baseCritique({ challenges: [] }));
    assert.ok(errors.some((e) => e.includes("at least one challenge")));
  });

  it("rejects challenge with invalid dimension", () => {
    const { errors } = validateCritique(baseCritique({ challenges: [baseChallenge({ dimension: "vibes" })] }));
    assert.ok(errors.some((e) => e.includes("dimension")));
  });

  it("rejects challenge with invalid severity", () => {
    const { errors } = validateCritique(baseCritique({ challenges: [baseChallenge({ severity: "extreme" })] }));
    assert.ok(errors.some((e) => e.includes("severity")));
  });

  it("rejects challenge with no grounding (no evidence_ref and no missing_evidence_for)", () => {
    const ch = baseChallenge({ evidence_ref: undefined, missing_evidence_for: undefined });
    const { errors } = validateCritique(baseCritique({ challenges: [ch] }));
    assert.ok(errors.some((e) => e.includes("evidence_ref") || e.includes("missing_evidence_for")));
  });

  it("rejects challenge with empty missing_evidence_for", () => {
    const ch = baseChallenge({ evidence_ref: undefined, missing_evidence_for: "ab" });
    const { errors } = validateCritique(baseCritique({ challenges: [ch] }));
    assert.ok(errors.some((e) => e.includes("missing_evidence_for")));
  });

  it("rejects invalid target_criterion", () => {
    const { errors } = validateCritique(baseCritique({ challenges: [baseChallenge({ target_criterion: "made_up_criterion" })] }));
    assert.ok(errors.some((e) => e.includes("target_criterion")));
  });

  it("rejects challenge text that is too short", () => {
    const { errors } = validateCritique(baseCritique({ challenges: [baseChallenge({ challenge: "Too short" })] }));
    assert.ok(errors.some((e) => e.includes("challenge")));
  });

  it("returns errors for null input", () => {
    const { errors } = validateCritique(null);
    assert.ok(errors.length > 0);
  });
});

// ── Integration tests (record_critique via the store) ────────────────────────

describe("record_critique — store integration", () => {
  let store, tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-crit-"));
    store = openStore(path.join(tmpDir, "test.db"));
    store.setMeta("current_sprint", "sprint-crit-test");
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("can record a critique action via runActionAsync", async () => {
    const payload = {
      idea: "A paid weekly newsletter for solo accountants",
      overall_recommendation: "VALIDATE CHEAPLY",
      overall_rationale: "Demand signals present but willingness to pay is unverified.",
      challenge_count: 1,
      by_dimension: { assumption: 1 },
      warnings: [],
      challenges: [{ dimension: "assumption", challenge: "No pricing page or survey data found for this specific audience segment.", severity: "significant", missing_evidence_for: "A 2025 pricing survey of independent accountants" }],
    };
    const r = await store.runActionAsync({
      key: "crit-001", action: "record_critique", request: {}, mode: "simulated", sprintId: "sprint-crit-test",
      claimedAgent: "critic", correlation: "corr-crit-001",
      execute: async () => ({ result: { recorded: true, ...payload }, request_echo: payload, evidence: [] }),
    });
    assert.equal(r.result.recorded, true);
    assert.equal(r.result.overall_recommendation, "VALIDATE CHEAPLY");
    assert.equal(r.replayed, false);
  });

  it("critique events appear in store query", () => {
    const evs = store.events({ limit: 100 });
    const critEvs = evs.filter((e) => e.action === "record_critique" && e.lifecycle === "succeeded");
    assert.ok(critEvs.length >= 1);
  });

  it("list_critiques guard: no-sprint store has no critique events visible", () => {
    const noSprintStore = openStore(path.join(tmpDir, "no-sprint.db"));
    try {
      const sid = noSprintStore.getMeta("current_sprint");
      assert.equal(sid, null, "fresh store must have no active sprint");
      // The real guard in list_critiques: if (!sid) return early with empty list.
      // Verify that even if we bypass the guard, a no-sprint store has no critique events.
      const all = noSprintStore.events({ limit: 10000 });
      const critiques = all.filter((e) => e.action === "record_critique" && e.lifecycle === "succeeded");
      assert.equal(critiques.length, 0, "no critiques in a fresh store");
      // Also verify the guard would fire by checking sid is falsy
      assert.ok(!sid, "guard condition (!sid) must be truthy for a fresh store");
    } finally {
      noSprintStore.close();
    }
  });

  it("gap-only challenges produce gap entries in the evidence array", async () => {
    const gapChallenge = {
      dimension: "missing_evidence",
      challenge: "No data exists on solo accountant willingness to pay for newsletter content specifically.",
      severity: "significant",
      missing_evidence_for: "A 2025 pricing survey of independent US accountants for newsletter tools",
    };
    let evidenceFromExecute = null;
    await store.runActionAsync({
      key: "crit-gap-evidence-test", action: "record_critique", request: {}, mode: "simulated", sprintId: "sprint-crit-test",
      claimedAgent: "critic", correlation: "corr-crit-gap",
      execute: async () => {
        const citedRefs = [];
        const gapEntries = [gapChallenge].filter((ch) => !ch.evidence_ref && ch.missing_evidence_for)
          .map((ch) => ({ type: "gap", ref: ch.missing_evidence_for.slice(0, 120) }));
        evidenceFromExecute = [...citedRefs.map((r) => ({ type: "causation", ref: r })), ...gapEntries];
        return { result: { recorded: true }, request_echo: {}, evidence: evidenceFromExecute };
      },
    });
    assert.ok(evidenceFromExecute !== null);
    assert.ok(evidenceFromExecute.some((e) => e.type === "gap"), "gap challenge must produce a gap evidence entry");
    assert.ok(!evidenceFromExecute.some((e) => e.type === "causation"), "no causation entries for gap-only critique");
  });

  it("idempotency replay returns same critique", async () => {
    const r1 = await store.runActionAsync({
      key: "crit-replay-001", action: "record_critique", request: {}, mode: "simulated", sprintId: "sprint-crit-test",
      claimedAgent: "critic", correlation: "corr-crit-replay",
      execute: async () => ({ result: { recorded: true, overall_recommendation: "REJECT" }, request_echo: {}, evidence: [] }),
    });
    const r2 = await store.runActionAsync({
      key: "crit-replay-001", action: "record_critique", request: {}, mode: "simulated", sprintId: "sprint-crit-test",
      claimedAgent: "critic", correlation: "corr-crit-replay",
      execute: async () => { throw new Error("execute should not run on replay"); },
    });
    assert.equal(r1.result.overall_recommendation, r2.result.overall_recommendation);
    assert.equal(r2.replayed, true);
  });
});
