// /genesis:discover: every candidate idea must cite a recorded signal (a supported or contradicted finding of the
// same venture), generic ideas are flagged and cannot be kept without a reason, the screen total is computed by the
// server, and at most five ideas are kept.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { genericFlag, resolveSignal, checkCandidates, overlap, SCREEN_CRITERIA, screenWeights, weightedScore, profileViolations } from "../mcp/discovery.js";

let n = 0; const key = (p) => `${p}-${process.pid}-${++n}-key`;
const finding = (claim, status = "supported") => ({
  agent: "research", question: "Signal (spending): what do owners already pay freelancers for?", claim, status, confidence: "medium", temporal: "current",
  sources: status === "supported" ? [{ url: "https://example.com/jobs", title: "Jobs", retrieved_at: "2026-12-11", tier: "primary", excerpt: "posted 40 times this month", excerpt_kind: "verbatim" }] : [],
  searches: status === "supported" ? [] : ["query tried"], idempotency_key: key("rr"),
});
const idea = (id, title, signals, extra = {}) => ({ id, title, buyer: "independent dental practice owners in the US", offer: `${title}: a fixed-price monthly report delivered by email`, price: "$99 a month", delivery: "agents compile the report from public data and send it", signals, ...extra });
const screen = (s, refs = []) => Object.fromEntries(SCREEN_CRITERIA.map((k) => [k, { score: s, refs }]));

describe("discovery rules (pure)", () => {
  test("generic ideas are flagged, specific ones are not", () => {
    assert.match(genericFlag({ title: "AI-powered newsletter", offer: "news" }), /AI newsletter/);
    assert.match(genericFlag({ title: "Uber for dog walking", offer: "app" }), /clone/);
    assert.match(genericFlag({ title: "Habit app", offer: "a habit app for everyone" }), /consumer app/);
    assert.equal(genericFlag({ title: "Insurance claim audit for dental practices", offer: "we re-check denied claims" }), null);
  });

  test("a signal must be a recorded finding with evidence, cited by at least 8 characters", () => {
    const fs_ = [{ id: "aaaaaaaa-1111", status: "supported" }, { id: "bbbbbbbb-2222", status: "unknown" }, { id: "aaaaaaaa-3333", status: "supported" }];
    assert.equal(resolveSignal("aaaaaaaa-1111", fs_).id, "aaaaaaaa-1111");
    assert.match(resolveSignal("aaaa", fs_).error, /too short/);
    assert.match(resolveSignal("aaaaaaaa", fs_).error, /matches 2/);
    assert.match(resolveSignal("bbbbbbbb", fs_).error, /not evidence/);
    assert.match(resolveSignal("cccccccc", fs_).error, /matches no research finding/);
    assert.equal(resolveSignal("bbbbbbbb", fs_, { anyStatus: true }).id, "bbbbbbbb-2222", "a score may cite a finding of any status");
  });

  test("the screen totals are computed, the kept ones rank first, and at most five are kept", () => {
    const fs_ = [{ id: "aaaaaaaa-1111", status: "supported", temporal: "current" }, { id: "dddddddd-4444", status: "supported", temporal: "historical" }];
    const two = ["aaaaaaaa", "dddddddd"];
    const many = Array.from({ length: 6 }, (_, i) => idea(`c${i + 1}`, `Idea number ${i + 1}`, two, { screen: screen(3), decision: "keep" }));
    assert.match(checkCandidates({ stage: "screened", candidates: many }, fs_).errors.join(), /keep at most 5/);
    const r = checkCandidates({ stage: "screened", candidates: [
      idea("c1", "Low scorer", two, { screen: screen(1), decision: "keep" }),
      idea("c2", "High scorer", two, { screen: screen(4), decision: "keep" }),
      idea("c3", "Dropped", ["aaaaaaaa"], { screen: screen(5), decision: "cut", cut_reason: "crowded: 40 sellers" }),
    ] }, fs_);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.candidates.map((c) => [c.id, c.total, c.score, c.rank]), [["c2", 28, 80, 1], ["c1", 7, 20, 2], ["c3", 35, 100, 3]]);
  });

  test("a kept idea needs two distinct signals, one of them current", () => {
    const fs_ = [{ id: "aaaaaaaa-1111", status: "supported", temporal: "historical" }, { id: "dddddddd-4444", status: "supported", temporal: "historical" }];
    const one = checkCandidates({ stage: "screened", candidates: [idea("c1", "Thin", ["aaaaaaaa"], { screen: screen(3), decision: "keep" })] }, fs_);
    assert.match(one.errors.join(), /at least two distinct signals/);
    const stale = checkCandidates({ stage: "screened", candidates: [idea("c1", "Stale", ["aaaaaaaa", "dddddddd"], { screen: screen(3), decision: "keep" })] }, fs_);
    assert.match(stale.errors.join(), /no current signal/);
  });

  test("the founder profile sets hard limits and moves the weights", () => {
    const p = { commitment: "side", hours_per_week: 8, model: "commercial", budget_usd: 500, ambition: "income_soon", risk: "low", customers: ["businesses"] };
    const c = { startup_cost_usd: 2000, hours_per_week: 20, model: "open_source", customer: "consumers", revenue_path: "sponsors" };
    const v = profileViolations(c, p).join(" | ");
    for (const re of [/costs \$2000.*budget is \$500/, /needs 20 hours.*has 8/, /wants a commercial business/, /no sustainability/, /sells to consumers/]) assert.match(v, re);
    assert.deepEqual(profileViolations({ startup_cost_usd: 0, hours_per_week: 5, model: "commercial", customer: "businesses" }, p), []);
    const side = screenWeights(p), big = screenWeights({ commitment: "full_time", ambition: "big", risk: "high" });
    assert.ok(side.speed > big.speed && big.size > side.size && big.moat > side.moat, JSON.stringify({ side, big }));
    const fast = { ...screen(1), speed: { score: 5 }, pays: { score: 5 } }, large = { ...screen(1), size: { score: 5 }, moat: { score: 5 } };
    assert.ok(weightedScore(fast, side) > weightedScore(large, side), "a side hustle ranks the quick, proven idea first");
    assert.ok(weightedScore(large, big) > weightedScore(fast, big), "a big ambition ranks the large, defensible idea first");
  });

  test("overlap is high for near-identical ideas and low for different ones", () => {
    const a = { title: "Dental claims audit", offer: "monthly audit of denied dental insurance claims" };
    assert.ok(overlap(a, a) === 1);
    assert.ok(overlap(a, { title: "Etsy bookkeeping checklist", offer: "weekly checklist for Etsy sellers" }) < 0.1);
  });
});

describe("record_candidates and list_candidates", () => {
  let t, company, srv, good, good2, gap;
  before(async () => {
    t = tmpDb("genesis-discover-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-discover" } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Discovery test", idea: "profile: a dental office manager", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    good = (await srv.call("record_research", finding("Practices post claim-appeal jobs weekly"))).data.event_id;
    gap = (await srv.call("record_research", finding("No count of practices found", "unknown"))).data.event_id;
    good2 = (await srv.call("record_research", finding("A billing tool raised prices 40% this year"))).data.event_id;
    assert.ok(good && gap, "findings recorded");
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("an idea that cites no evidence is refused, and nothing is recorded", async () => {
    const r = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [idea("c1", "Claim appeals", [good]), idea("c2", "Practice census", [gap])], idempotency_key: key("rc") });
    assert.equal(r.ok, false); assert.match(r.text, /c2 .*not evidence/);
    const l = await srv.call("list_candidates", {});
    assert.equal(l.data.stage, null);
  });

  test("generated ideas are recorded with resolved signals and generic flags", async () => {
    const r = await srv.call("record_candidates", { agent: "atlas", stage: "generated", profile: "dental office manager, 5 hours a week, $0",
      candidates: [idea("c1", "Claim appeals desk", [good.slice(0, 8)]), idea("c2", "AI-powered newsletter for dentists", [good])], idempotency_key: key("rc") });
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(r.data.generic_flags.map((g) => g.id), ["c2"]);
    const l = await srv.call("list_candidates", {});
    assert.equal(l.data.stage, "generated"); assert.equal(l.data.profile, "dental office manager, 5 hours a week, $0");
    assert.deepEqual(l.data.candidates[0].signals, [good], "a prefix is stored as the full event id");
  });

  test("a generic idea cannot be kept without a reason; the screened list ranks and shows in venture_status", async () => {
    const both = (c2) => [idea("c1", "Claim appeals desk", [good, good2], { screen: screen(4, [good, gap]), decision: "keep" }), idea("c2", "AI-powered newsletter for dentists", [good], { screen: screen(2), ...c2 })];
    const refused = await srv.call("record_candidates", { agent: "atlas", stage: "screened", candidates: both({ decision: "keep" }), idempotency_key: key("rc") });
    assert.equal(refused.ok, false); assert.match(refused.text, /generic/);
    const r = await srv.call("record_candidates", { agent: "atlas", stage: "screened", candidates: both({ decision: "cut", cut_reason: "generic and free alternatives exist" }), idempotency_key: key("rc") });
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(r.data.kept, ["c1"]);
    assert.deepEqual(r.data.ranking.map((x) => [x.id, x.total, x.score]), [["c1", 28, 80], ["c2", 14, 40]]);
    const s = await srv.call("venture_status", {});
    assert.deepEqual(s.data.discovery, { stage: "screened", candidates: 2, kept: ["c1"] });
  });

  test("the benchmark reads the discovery run and the ideas validated from it", async () => {
    const disc = (await srv.call("venture_status", {})).data.venture;
    await srv.call("begin_sprint", { agent: "atlas", name: "Claim appeals desk", idea: `appeals for dental practices (from ${disc} c1)`, operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    const r = spawnSync(process.execPath, ["--no-warnings", "scripts/discover-benchmark.js", "--db", path.join(t.dir, "genesis.db"), "--json"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    const run = rep.discovery_runs.find((d) => d.venture === disc);
    assert.equal(run.ideas, 2); assert.equal(run.every_idea_cites_a_signal, true);
    assert.deepEqual(run.generic, ["c2"]); assert.deepEqual(run.kept, ["c1"]);
    assert.deepEqual(run.signals, { spending: 2 });
    assert.deepEqual(run.validated.map((x) => [x.candidate, x.outcome]), [["c1", null]]);
    await srv.call("use_venture", { agent: "atlas", sprint_id: disc });
  });

  test("with a founder profile, ideas must state cost, hours, model and customer, and those over the limits are refused", async () => {
    await srv.call("begin_sprint", { agent: "atlas", name: "Discovery profile test", idea: "side-hustle profile", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    const sig = (await srv.call("record_research", finding("Stores post theme-speed jobs weekly"))).data.event_id;
    const p = await srv.call("record_profile", { agent: "atlas", commitment: "side", model: "commercial", budget_usd: 200, ambition: "income_soon", risk: "low", customers: ["businesses"], fields: ["e-commerce"], idempotency_key: key("rp") });
    assert.equal(p.ok, true, p.text);
    assert.equal(p.data.profile.hours_per_week, 8, "hours default from the commitment");
    assert.ok(p.data.screen_weights.speed > 1);
    const fit = { startup_cost_usd: 50, hours_per_week: 5, model: "commercial", customer: "businesses", revenue_path: "monthly fee" };
    const bare = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [idea("c1", "Theme speed audit", [sig])], idempotency_key: key("rc") });
    assert.equal(bare.ok, false); assert.match(bare.text, /missing startup_cost_usd/);
    const over = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [idea("c1", "Theme speed audit", [sig], fit), idea("c2", "Agency platform", [sig], { ...fit, startup_cost_usd: 5000, hours_per_week: 30 })], idempotency_key: key("rc") });
    assert.equal(over.ok, false); assert.match(over.text, /c2 .*costs \$5000.*budget is \$200/); assert.match(over.text, /needs 30 hours/);
    const ok = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [idea("c1", "Theme speed audit", [sig], fit)], idempotency_key: key("rc") });
    assert.equal(ok.ok, true, ok.text); assert.equal(ok.data.profile_applied, true);
    const l = await srv.call("list_candidates", {});
    assert.equal(l.data.profile.budget_usd, 200);
  });

  test("only Atlas may record candidates", async () => {
    const r = await srv.call("record_candidates", { agent: "strategy", stage: "generated", candidates: [idea("c1", "Claim appeals desk", [good])], idempotency_key: key("rc") }, { as: "strategy" });
    assert.equal(r.ok, false); assert.match(r.text, /UNAUTHORIZED|not allowed|atlas/i);
  });
});
