// The data provider registry. Each provider is one file in this folder exporting the same shape:
//   name, title, paid, env (the .env names it needs), host, answers (question kinds), sends, returns,
//   cost_per_call_usd, limits, maxTerms, fields, estimateCost(query), lookup(query, {fetch, env}) → {values,
//   source_url, cost_usd}, summarize(values) → one line, and for a paid provider secrets(env) → values to scrub.
// Which providers are usable depends on .env:
//   - free providers are off unless GENESIS_DATA_PROVIDERS turns them on (free, all, or a comma list of names);
//   - a paid provider is usable when its keys are present (and, in a venture, only with the founder's consent);
//   - GENESIS_DATA_PROVIDERS=off turns every provider off.
// With nothing set, no provider is usable and Genesis behaves exactly as it did before providers existed.
import dataforseo from "./dataforseo.js";
import hackernews from "./hackernews.js";
import github from "./github.js";
import npm from "./npm.js";
import stackexchange from "./stackexchange.js";

export const PROVIDERS = [dataforseo, hackernews, github, npm, stackexchange];
export const NAMES = PROVIDERS.map((p) => p.name);
export const get = (name) => PROVIDERS.find((p) => p.name === name) ?? null;

// The question kinds providers answer, in the founder's words.
export const QUESTIONS = {
  search_demand: "How many people search for this?",
  advertiser_spend: "Do advertisers pay to reach these people?",
  developers_ask: "Do developers ask for it?",
  existing_alternative: "Does a free or open alternative already exist?",
};

function setting(env) {
  const raw = String(env.GENESIS_DATA_PROVIDERS ?? "").trim().toLowerCase();
  if (!raw) return { mode: "default" };
  if (["off", "none", "0", "false"].includes(raw)) return { mode: "off" };
  if (["free", "all", "on"].includes(raw)) return { mode: "free" };
  return { mode: "list", names: raw.split(/[\s,]+/).filter(Boolean) };
}

export function status(env = process.env) {
  const s = setting(env);
  return PROVIDERS.map((p) => {
    const missing = p.env.filter((k) => !String(env[k] ?? "").trim());
    let usable = true, reason = null, how = null;
    if (s.mode === "off") { usable = false; reason = "GENESIS_DATA_PROVIDERS=off turns every provider off"; how = "remove GENESIS_DATA_PROVIDERS=off from .env"; }
    else if (s.mode === "list" && !s.names.includes(p.name)) { usable = false; reason = `not in GENESIS_DATA_PROVIDERS (${s.names.join(", ")})`; how = `add ${p.name} to GENESIS_DATA_PROVIDERS in .env`; }
    else if (!p.paid && s.mode === "default") { usable = false; reason = "free providers are off by default"; how = "add GENESIS_DATA_PROVIDERS=free to .env"; }
    if (usable && missing.length) { usable = false; reason = `missing ${missing.join(" and ")} in .env`; how = `add ${missing.join(" and ")} to .env (see .env.example)`; }
    return { name: p.name, title: p.title, paid: p.paid, usable, reason, how_to_enable: usable ? null : how, missing_env: missing,
      cost_per_call_usd: p.cost_per_call_usd, answers: p.answers.map((a) => QUESTIONS[a] ?? a), sends: p.sends, returns: p.returns, limits: p.limits, host: p.host };
  });
}

export const usable = (name, env = process.env) => status(env).find((s) => s.name === name)?.usable === true;

// Every value that must never be recorded: the keys of every provider that has them.
export function secrets(env = process.env) { return PROVIDERS.flatMap((p) => (typeof p.secrets === "function" ? p.secrets(env) : [])); }
export function scrub(value, list = secrets()) {
  if (!list.length) return value;
  let s = JSON.stringify(value);
  for (const k of list) s = s.split(k).join("[redacted]");
  return JSON.parse(s);
}

// Checks a query's shape against the provider: which fields it takes and how many terms.
export function validateQuery(p, q) {
  const errs = [];
  for (const k of Object.keys(q ?? {})) if (!p.fields.includes(k)) errs.push(`${p.name} does not take "${k}" (it takes ${p.fields.join(", ")})`);
  if ((q?.terms ?? []).length > p.maxTerms) errs.push(`${p.name} takes at most ${p.maxTerms} term${p.maxTerms === 1 ? "" : "s"} per lookup`);
  return errs;
}
