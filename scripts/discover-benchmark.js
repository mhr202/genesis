#!/usr/bin/env -S node --no-warnings
// Grades /genesis:discover runs from the log, read-only. See docs/methods/discovery-benchmark.md.
//
//   node scripts/discover-benchmark.js [--project DIR | --db FILE] [--json]
//
// For every discovery venture (one with recorded candidates) it reports: signals by kind, ideas generated, ideas
// flagged as generic, ideas kept, and the verdicts of the ideas validated from it (ventures whose idea says
// "(from <discovery id> c<n>)"). Across ventures it reports the most similar pair of ideas from different profiles.
// Ventures named "Baseline ..." are ideas generated without signals and validated the same way; their verdicts are
// the comparison the funnel has to beat.
import path from "node:path";
import fs from "node:fs";
import { openStore } from "../mcp/store.js";
import { overlap, profileViolations } from "../mcp/discovery.js";

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const project = path.resolve(arg("--project") ?? process.cwd());
const db = arg("--db") ? path.resolve(arg("--db")) : path.join(project, ".genesis", "genesis.db");
if (!fs.existsSync(db)) { console.error(`No Genesis log at ${db}`); process.exit(1); }
const store = openStore(db);
const GOOD = new Set(["PROCEED", "VALIDATE CHEAPLY"]);

const ok = (e, a) => e.kind === "action" && e.action === a && e.lifecycle === "succeeded";
const ventures = store.sprintIds().filter((id) => id !== "(none)").map((id) => {
  const ev = store.events({ sprintId: id, limit: 100_000 }).filter((e) => e.sprint_id === id);
  const start = ev.find((e) => e.kind === "system" && e.payload?.message === "sprint started")?.payload ?? {};
  const decision = ev.filter((e) => ok(e, "record_decision")).at(-1);
  return { id, name: start.name ?? id, idea: start.idea ?? "", ev,
    outcome: decision?.payload?.result?.outcome ?? decision?.payload?.request_echo?.outcome ?? null,
    candidates: ev.filter((e) => ok(e, "record_candidates")).at(-1)?.payload?.result ?? null };
});

const discoveries = ventures.filter((v) => v.candidates).map((v) => {
  const signals = v.ev.filter((e) => ok(e, "record_research")).map((e) => e.payload.request_echo);
  const kinds = {};
  for (const s of signals) { const m = /^Signal \((\w+)\)/i.exec(s.question ?? ""); if (m && ["supported", "contradicted"].includes(s.status)) kinds[m[1].toLowerCase()] = (kinds[m[1].toLowerCase()] ?? 0) + 1; }
  const list = v.candidates.candidates ?? [];
  const validated = ventures.filter((w) => w.idea.includes(`(from ${v.id} `)).map((w) => ({ venture: w.id, candidate: /\(from \S+ (c\d+)\)/.exec(w.idea)?.[1] ?? null, outcome: w.outcome }));
  let profile = null; try { profile = JSON.parse(store.getMeta(`sprint_profile:${v.id}`) ?? "null"); } catch { /* none */ }
  const fit_violations = profile ? list.filter((c) => c.decision === "keep").flatMap((c) => profileViolations(c, profile).map((x) => `${c.id} ${x}`)) : [];
  return { venture: v.id, profile: v.idea, founder: profile ? { commitment: profile.commitment, model: profile.model, budget_usd: profile.budget_usd, ambition: profile.ambition, risk: profile.risk } : null, fit_violations, stage: v.candidates.stage, signals: kinds, ideas: list.length,
    every_idea_cites_a_signal: list.every((c) => (c.signals ?? []).length > 0),
    generic: list.filter((c) => c.generic).map((c) => c.id), kept: v.candidates.kept ?? [],
    validated, validated_good: validated.filter((x) => GOOD.has(x.outcome)).length, list };
});

let worst = null;
for (let i = 0; i < discoveries.length; i++) for (let j = i + 1; j < discoveries.length; j++)
  for (const a of discoveries[i].list) for (const b of discoveries[j].list) {
    const o = overlap(a, b);
    if (!worst || o > worst.overlap) worst = { overlap: Math.round(o * 100) / 100, a: `${discoveries[i].venture} ${a.id} "${a.title}"`, b: `${discoveries[j].venture} ${b.id} "${b.title}"` };
  }

const baseline = ventures.filter((v) => /^baseline\b/i.test(v.name) && v.outcome);
const rate = (xs) => xs.length ? Math.round((100 * xs.filter((x) => GOOD.has(x)).length) / xs.length) : null;
const funnelOutcomes = discoveries.flatMap((d) => d.validated.map((x) => x.outcome).filter(Boolean));
const report = {
  project, discovery_runs: discoveries.map(({ list, ...d }) => d),
  most_similar_ideas_across_profiles: worst, // above 0.5 means two profiles got essentially the same idea
  validation: { funnel: { validated: funnelOutcomes.length, proceed_or_test_cheaply_pct: rate(funnelOutcomes) },
    baseline: { validated: baseline.length, proceed_or_test_cheaply_pct: rate(baseline.map((v) => v.outcome)) } },
};
store.close();

if (process.argv.includes("--json")) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }
console.log(`Discovery benchmark for ${project}\n`);
if (!discoveries.length) console.log("No discovery runs yet. Run /genesis:discover first.");
for (const d of report.discovery_runs) {
  console.log(`${d.venture}: ${d.profile}`);
  console.log(`  signals: ${Object.entries(d.signals).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);
  console.log(`  ideas: ${d.ideas} (every one cites a signal: ${d.every_idea_cites_a_signal ? "yes" : "NO"}), generic: ${d.generic.length}, kept: ${d.kept.length}, stage: ${d.stage}`);
  if (d.founder) console.log(`  founder: ${Object.values(d.founder).join(", ")}; kept ideas that break the profile: ${d.fit_violations.length ? d.fit_violations.join("; ") : "none"}`);
  console.log(`  validated: ${d.validated.map((x) => `${x.candidate} ${x.outcome ?? "not decided"}`).join(", ") || "none yet"}`);
}
if (worst) console.log(`\nMost similar ideas across profiles: ${worst.overlap} (${worst.a} vs ${worst.b})${worst.overlap > 0.5 ? "  <- too similar" : ""}`);
const v = report.validation;
console.log(`\nValidated from the funnel: ${v.funnel.validated}, PROCEED or VALIDATE CHEAPLY: ${v.funnel.proceed_or_test_cheaply_pct ?? "-"}%`);
console.log(`Validated baseline ideas: ${v.baseline.validated}, PROCEED or VALIDATE CHEAPLY: ${v.baseline.proceed_or_test_cheaply_pct ?? "-"}%`);
