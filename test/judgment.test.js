// The judgment test set (ADR-020). The ordering check runs on the committed results and never needs the local store;
// a stale prompt hash only warns here (npm run judgment:check is the release check that fails on it).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { orderingProblems, scoreOf, promptHash, readJson, buildResults, RESULTS_FILE, SET_FILE } from "../scripts/judgment.js";
import { CRITERIA } from "../mcp/scoring.js";

const flat = (fill, overrides = {}) => Object.fromEntries(CRITERIA.map((c) => [c, c in overrides ? overrides[c] : fill]));

describe("the judgment ordering", () => {
  test("scores are recomputed in code from the recorded criteria, leaving unknowns out", () => {
    assert.equal(scoreOf(flat(4)), 80);
    assert.equal(scoreOf(flat(4, { defensibility: null, unit_economics: null })), 80);
    assert.equal(scoreOf(flat(4, { demand_evidence: null })), null, "no demand evidence, no score");
  });
  test("a backtest that does not score above every discovery idea is a problem", () => {
    const ok = orderingProblems([{ label: "B", kind: "backtest", criteria: flat(4) }, { label: "D", kind: "discovery", criteria: flat(3) }]);
    assert.deepEqual(ok.problems, []);
    const tie = orderingProblems([{ label: "B", kind: "backtest", criteria: flat(3) }, { label: "D", kind: "discovery", criteria: flat(3) }]);
    assert.match(tie.problems[0], /backtest B \(60\) does not score above discovery idea D \(60\)/);
    const unscored = orderingProblems([{ label: "B", kind: "backtest", criteria: flat(4, { demand_evidence: null }) }]);
    assert.match(unscored.problems[0], /has no score/);
  });
  test("results take each venture's latest current-scale evaluation, and list the ones not rescored", () => {
    const set = { ventures: [{ label: "B", kind: "backtest", sprint_id: "s-b" }, { label: "D", kind: "discovery", sprint_id: "s-d" }] };
    const crit = Object.fromEntries(CRITERIA.map((c) => [c, { score: 4, evidence_refs: ["x"] }]));
    const { results, missing } = buildResults(set, [
      { sprint_id: "s-b", event_id: "old", ts: "2026-12-12T01:00:00Z", scoring_version: 1, criteria: {} },
      { sprint_id: "s-b", event_id: "new", ts: "2026-12-12T02:00:00Z", scoring_version: 2, criteria: crit, fatal_risks: {} },
    ], "h");
    assert.deepEqual(missing, ["D"]); assert.equal(results.complete, false);
    assert.equal(results.ventures[0].evaluation_id, "new"); assert.equal(results.ventures[0].criteria.customer_pain, 4);
  });
});

describe("the recorded judgment set", () => {
  const set = readJson(SET_FILE), results = readJson(RESULTS_FILE);
  test("lists the nine ventures: three backtests and six discovery ideas", () => {
    assert.equal(set.ventures.length, 9);
    assert.equal(set.ventures.filter((v) => v.kind === "backtest").length, 3);
  });
  test("every backtest scores above every discovery idea", { skip: results ? false : "no judgment results recorded yet (npm run judgment:record)" }, (t) => {
    const { problems } = orderingProblems(results.ventures);
    assert.deepEqual(problems, [], "the evaluator no longer ranks known successes above the discovery ideas");
    if (results.prompt_hash !== promptHash()) {
      const w = "warning: the evaluator or decision prompt changed since the judgment set was recorded; run npm run judgment:check before a release";
      t.diagnostic(w); console.warn(w);
    }
    if (!results.complete) t.diagnostic(`warning: the judgment results cover ${results.ventures.length} of ${set.ventures.length} ventures`);
  });
});
