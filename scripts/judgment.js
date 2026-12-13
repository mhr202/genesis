#!/usr/bin/env node
// The judgment test set (ADR-020): nine validated ventures, three of them backtests of products known to have
// succeeded. Rescored on their recorded findings, every backtest must score above every discovery idea.
//
//   npm run judgment:record [-- --from <file.json>]
//       Reads the latest current-scale evaluation of each venture in test/judgment/set.json from this project's
//       store (or from a JSON file of list_evaluations output), checks the ordering, and writes
//       test/judgment/results.json with the hash of the evaluator and decision prompts. Refuses to write when the
//       ordering fails.
//   npm run judgment:check
//       Run before a release. Fails when results.json is missing or incomplete, when the evaluator or decision prompt
//       changed since it was recorded (rescore the set with /genesis:rescore, then judgment:record), or when the
//       ordering fails.
//
// npm test only checks the ordering in results.json and warns about a stale hash; it never needs the local store.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { CRITERIA, scoreView } from "../mcp/scoring.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SET_FILE = path.join(ROOT, "test", "judgment", "set.json");
export const RESULTS_FILE = path.join(ROOT, "test", "judgment", "results.json");
export const PROMPT_FILES = [".claude/agents/evaluator.md", ".claude/agents/decision.md"];

export function promptHash(root = ROOT) {
  const h = crypto.createHash("sha256");
  for (const f of PROMPT_FILES) { h.update(f); h.update("\0"); h.update(fs.readFileSync(path.join(root, f))); h.update("\0"); }
  return h.digest("hex");
}

// Recompute a venture's score in code from its recorded criteria ({name: score | null}).
export function scoreOf(criteria) {
  return scoreView(Object.fromEntries(CRITERIA.map((c) => [c, Number.isInteger(criteria?.[c]) ? { score: criteria[c] } : { known: false, missing: "not known" }]))).score;
}

// Every backtest must score above every discovery idea. A backtest with no score fails; a discovery idea with no
// score counts as below.
export function orderingProblems(ventures) {
  const scored = ventures.map((v) => ({ ...v, score: scoreOf(v.criteria) }));
  const backtests = scored.filter((v) => v.kind === "backtest"), discovery = scored.filter((v) => v.kind === "discovery");
  const problems = [];
  for (const b of backtests) {
    if (b.score === null) { problems.push(`backtest ${b.label} has no score (not enough evidence)`); continue; }
    for (const d of discovery) if (d.score !== null && d.score >= b.score) problems.push(`backtest ${b.label} (${b.score}) does not score above discovery idea ${d.label} (${d.score})`);
  }
  return { problems, scored };
}

export const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);

// The latest current-scale evaluation per venture, from a list of evaluation records ({sprint_id, event_id, ts, criteria, fatal_risks, scoring_version}).
function latestBySprint(evals) {
  const by = new Map();
  for (const e of evals) if (e.scoring_version === 2 && (!by.has(e.sprint_id) || by.get(e.sprint_id).ts < e.ts)) by.set(e.sprint_id, e);
  return by;
}
const flatten = (criteria) => Object.fromEntries(CRITERIA.map((c) => [c, criteria?.[c] && criteria[c].known !== false && Number.isInteger(criteria[c].score) ? criteria[c].score : null]));

async function fromStore(set) {
  const { openStore } = await import("../mcp/store.js");
  const { STORE_FILE } = await import("../mcp/paths.js");
  if (!fs.existsSync(STORE_FILE)) throw new Error(`no store at ${STORE_FILE}: judgment:record reads the ventures from this project's .genesis folder`);
  const store = openStore(STORE_FILE);
  try {
    return set.ventures.flatMap((v) => store.events({ sprintId: v.sprint_id, limit: 100_000 })
      .filter((e) => e.sprint_id === v.sprint_id && e.kind === "action" && e.action === "record_evaluation" && e.lifecycle === "succeeded")
      .map((e) => ({ sprint_id: v.sprint_id, event_id: e.id, ts: e.ts, scoring_version: e.payload?.request_echo?.scoring_version ?? 1, criteria: e.payload?.request_echo?.criteria, fatal_risks: e.payload?.request_echo?.fatal_risks })));
  } finally { store.close?.(); }
}

// --from: a JSON array of {sprint_id, evaluations: [list_evaluations entries]} or of evaluation entries with sprint_id.
function fromFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return raw.flatMap((x) => (Array.isArray(x.evaluations) ? x.evaluations.map((e) => ({ ...e, sprint_id: x.sprint_id })) : [x]))
    .map((e) => ({ sprint_id: e.sprint_id, event_id: e.event_id, ts: e.ts, scoring_version: e.scoring_version ?? 1, criteria: e.criteria, fatal_risks: e.fatal_risks }));
}

export function buildResults(set, evals, hash) {
  const latest = latestBySprint(evals);
  const ventures = [], missing = [];
  for (const v of set.ventures) {
    const e = latest.get(v.sprint_id);
    if (!e) { missing.push(v.label); continue; }
    ventures.push({ label: v.label, kind: v.kind, sprint_id: v.sprint_id, evaluation_id: e.event_id, evaluated_at: e.ts, criteria: flatten(e.criteria), fatal: Object.values(e.fatal_risks ?? {}).some((x) => x === true) });
  }
  return { results: { recorded_at: new Date().toISOString(), prompt_hash: hash, prompt_files: PROMPT_FILES, complete: missing.length === 0, ventures }, missing };
}

const table = (scored) => scored.map((v) => `  ${v.kind.padEnd(9)} ${String(v.score ?? "-").padStart(3)}  ${v.label}`).join("\n");

async function main(argv) {
  const cmd = argv[0];
  const set = readJson(SET_FILE);
  if (!set) { console.error(`missing ${path.relative(ROOT, SET_FILE)}`); return 1; }
  if (cmd === "record") {
    const i = argv.indexOf("--from");
    const evals = i >= 0 ? fromFile(path.resolve(argv[i + 1])) : await fromStore(set);
    const { results, missing } = buildResults(set, evals, promptHash());
    const { problems, scored } = orderingProblems(results.ventures);
    console.log(table(scored));
    if (missing.length) console.log(`\nNot rescored on the current scale yet: ${missing.join(", ")}`);
    if (problems.length) { console.error(`\nThe ordering fails, so results.json was not written:\n- ${problems.join("\n- ")}`); return 1; }
    fs.writeFileSync(RESULTS_FILE, JSON.stringify(results, null, 2) + "\n");
    console.log(`\nWrote ${path.relative(ROOT, RESULTS_FILE)} (${results.ventures.length} of ${set.ventures.length} ventures).`);
    return 0;
  }
  if (cmd === "check") {
    const results = readJson(RESULTS_FILE);
    if (!results) { console.error("No judgment results recorded. Rescore the set with /genesis:rescore, then npm run judgment:record."); return 1; }
    const errors = [];
    if (results.prompt_hash !== promptHash()) errors.push("The evaluator or decision prompt changed since the judgment set was recorded. Rescore the nine ventures in test/judgment/set.json with /genesis:rescore, then run npm run judgment:record.");
    const have = new Set(results.ventures.map((v) => v.sprint_id));
    const missing = set.ventures.filter((v) => !have.has(v.sprint_id)).map((v) => v.label);
    if (missing.length) errors.push(`Not in the recorded results: ${missing.join(", ")}.`);
    const { problems, scored } = orderingProblems(results.ventures);
    errors.push(...problems);
    console.log(table(scored));
    if (errors.length) { console.error(`\njudgment:check failed:\n- ${errors.join("\n- ")}`); return 1; }
    console.log("\njudgment:check passed: every backtest scores above every discovery idea, and the prompts match.");
    return 0;
  }
  console.error("usage: node scripts/judgment.js record [--from file.json] | check");
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
