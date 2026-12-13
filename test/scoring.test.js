// ADR-020 through the real server: what a cited finding counts as, the score line and coverage, the PROCEED floor on
// the decision, the old scale, rescore_of, and the none_found finding.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { openStore } from "../mcp/store.js";
import { FATAL_RISKS, today } from "../mcp/grounding.js";
import { CRITERIA } from "../mcp/scoring.js";
import { scoredCriteria, proceedCriteria } from "./helpers/evaluation.js";

let n = 0; const key = (p) => `${p}-${++n}-${process.pid}`;
const fatals = Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));
const IDEA = "bookkeeping clean-up for small landlords";

describe("scoring through the server", () => {
  let t, company, srv, paid, market, none, unsupported, crit;
  const evaluate = (criteria, extra = {}) => srv.call("record_evaluation", { agent: "evaluator", idea: IDEA, summary: "Scored from the recorded findings.", criteria, fatal_risks: fatals, recommendation: "VALIDATE CHEAPLY", recommendation_rationale: "Test the paid offer first.", idempotency_key: key("eval"), ...extra });
  const decide = (evaluation_ref, outcome, extra = {}) => srv.call("record_decision", { agent: "decision", idea: IDEA, outcome, rationale: "Decided from the evaluation and the critique on record.", evaluation_ref, critique_ref: crit, idempotency_key: key("dec"),
    ...(outcome === "VALIDATE CHEAPLY" ? { validation_experiments: [{ hypothesis: "Landlords pay $99 for a clean-up", method: "A deposit page sent to 50 landlords", cost_estimate_usd: 0, time_estimate_days: 14 }] } : {}), ...extra });

  before(async () => {
    t = tmpDb("genesis-scoring-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-scoring" } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Scoring", idea: IDEA });
    const r = (o) => srv.call("record_research", { agent: "research", question: "Do landlords pay for bookkeeping clean-up?", confidence: "medium", temporal: "current", idempotency_key: key("rr"), ...o });
    paid = (await r({ claim: "Clean-up services for landlords sell at $99 to $300.", status: "supported", sources: [{ url: "https://example.com/cleanup", retrieved_at: today(), tier: "secondary" }] })).data.event_id;
    market = (await r({ claim: "Three clean-up services list hundreds of paying landlord clients.", status: "supported", sources: [{ url: "https://example.com/cleanup-clients", retrieved_at: today(), tier: "secondary" }] })).data.event_id;
    const nf = await r({ claim: "No landlord was found asking for this in forums.", status: "none_found", confidence: "low", searches: ["landlord bookkeeping clean-up help"], searched_where: ["r/Landlord", "BiggerPockets forums"] });
    assert.equal(nf.ok, true, nf.text); none = nf.data.event_id;
    unsupported = (await r({ claim: "Landlords switch bookkeeping tools yearly.", status: "unsupported", confidence: "low", searches: ["landlords switch bookkeeping software"] })).data.event_id;
    crit = (await srv.call("record_critique", { agent: "critic", idea: IDEA, challenges: [{ dimension: "assumption", challenge: "Nobody was found asking for this.", severity: "significant", evidence_ref: none }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Demand is not shown yet.", idempotency_key: key("crit") })).data.event_id;
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("a none_found finding needs the places searched, and lists them", async () => {
    const bad = await srv.call("record_research", { agent: "research", question: "Any complaints?", claim: "No complaints were found.", status: "none_found", confidence: "low", temporal: "current", searches: ["complaints"], idempotency_key: key("rr") });
    assert.equal(bad.ok, false); assert.match(bad.text, /none_found needs searched_where/);
    const f = (await srv.call("list_research", { status: "none_found" })).data.findings;
    assert.equal(f.length, 1); assert.deepEqual(f[0].searched_where, ["r/Landlord", "BiggerPockets forums"]);
  });

  test("a search that found nothing is known and scores low where absence is bad", async () => {
    const high = await evaluate(scoredCriteria([paid, market], { demand_evidence: 3 }), {});
    assert.equal(high.ok, true, high.text);
    const onlyNone = scoredCriteria([paid, market], {});
    onlyNone.demand_evidence = { score: 3, evidence_refs: [none] };
    const r = await evaluate(onlyNone);
    assert.equal(r.ok, false); assert.match(r.text, /demand_evidence rests only on findings where the search found nothing/);
    onlyNone.demand_evidence = { score: 1, evidence_refs: [unsupported] };
    const ok = await evaluate(onlyNone);
    assert.equal(ok.ok, true, ok.text); assert.equal(ok.data.known_count, 14, "an unsupported finding with its searches counts as known too");
  });

  test("one finding cannot count for both payment criteria", async () => {
    const c = scoredCriteria([paid, market]);
    c.paying_market_proof.evidence_refs = [market, paid];
    const r = await evaluate(c);
    assert.equal(r.ok, false); assert.match(r.text, /willingness_to_pay and paying_market_proof cite the same findings/);
  });

  test("ids that are not this venture's findings are refused", async () => {
    const r = await evaluate(scoredCriteria(["00000000-0000-0000-0000-000000000000"]));
    assert.equal(r.ok, false); assert.match(r.text, /cites ids that are not findings, comparables or lookups of this venture/);
  });

  test("list_evaluations gives the score line with its coverage and the note, or what is missing", async () => {
    const few = await evaluate(scoredCriteria([paid, market], Object.fromEntries(CRITERIA.slice(6).map((c) => [c, null]))));
    assert.equal(few.ok, true, few.text); assert.equal(few.data.score, null);
    const latest = (await srv.call("list_evaluations", {})).data.evaluations[0];
    assert.match(latest.score_line, /^Not enough evidence to score: only 6 of 14 criteria have evidence/);
    assert.match(latest.score_note, /does not predict the outcome, which also depends on the founder's reach and execution/);
    assert.equal(latest.not_known.length, 8); assert.ok(latest.criteria, "the criteria are returned");
    const status = (await srv.call("venture_status", {})).data;
    assert.match(status.score.line, /^Not enough evidence to score/);
  });

  test("PROCEED on the decision needs an evaluation that clears the floor; other outcomes only warn", async () => {
    const weak = (await evaluate(scoredCriteria([paid, market], {}, 3))).data.event_id;
    const r = await decide(weak, "PROCEED");
    assert.equal(r.ok, false); assert.match(r.text, /PROCEED is not allowed by evaluation .*willingness_to_pay is 3, below 4/);
    const strong = await evaluate(proceedCriteria([paid, market]));
    assert.equal(strong.ok, true, strong.text); assert.equal(strong.data.band, "PROCEED"); assert.equal(strong.data.score_line, "80 out of 100, based on 14 of 14 criteria");
    assert.ok(strong.data.warnings.some((w) => w.includes("put this in PROCEED")), "recommending less than the band is allowed, with a warning");
    const v = await decide(strong.data.event_id, "VALIDATE CHEAPLY");
    assert.equal(v.ok, true, v.text); assert.ok(v.data.warnings.some((w) => w.includes("puts this in PROCEED")));
    const p = await decide(strong.data.event_id, "PROCEED");
    assert.equal(p.ok, true, p.text);
  });

  test("PROCEED cannot rest on an old-scale evaluation", async () => {
    const store = openStore(path.join(t.dir, "genesis.db"));
    const sid = store.getMeta("current_sprint");
    const old = store.append({ kind: "action", action: "record_evaluation", mode: "simulated", lifecycle: "succeeded", sprint_id: sid, claimed_agent: "evaluator", correlation_id: "corr-old-scale",
      payload: { result: { recorded: true, aggregate_score: 75 }, request_echo: { idea: IDEA, recommendation: "PROCEED", aggregate_score: 75 } } }).id;
    store.close();
    const r = await decide(old, "PROCEED");
    assert.equal(r.ok, false); assert.match(r.text, /on the old scale: rescore the venture first/);
    const listed = (await srv.call("list_evaluations", {})).data.evaluations.find((e) => e.event_id === old);
    assert.match(listed.score_line, /75 out of 100 \(old scale/);
  });

  test("a rescore points at the evaluation it replaces and keeps its old score line", async () => {
    const prev = (await srv.call("list_evaluations", {})).data.evaluations.find((e) => e.scoring_version === 2 && e.score !== null);
    const r = await evaluate(scoredCriteria([paid, market], {}, 3), { rescore_of: prev.event_id.slice(0, 12) });
    assert.equal(r.ok, true, r.text); assert.equal(r.data.rescore_of, prev.event_id); assert.equal(r.data.previous_line, prev.score_line);
    const bad = await evaluate(scoredCriteria([paid, market], {}, 3), { rescore_of: "ffffffff-0000" });
    assert.equal(bad.ok, false); assert.match(bad.text, /rescore_of .* is not an evaluation of this venture/);
  });
});
