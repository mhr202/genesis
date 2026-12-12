// Comparables (ADR-019): what happened to real products like this idea. The research agent records each one with
// record_comparable; everything here is pure code over the recorded events: the latest record per product, whether
// the step is done, the base rate, and the report's "What happened to similar products" section.
export const STATUSES = ["active", "shut_down", "acquired", "abandoned", "unknown"];
export const STATUS_WORDS = { active: "Active", shut_down: "Shut down", acquired: "Acquired", abandoned: "Abandoned", unknown: "Unknown" };
export const METRICS = ["revenue", "reviews", "installs", "team_size", "customers", "downloads", "other"];
export const KEY_METRICS = ["revenue", "reviews", "installs", "team_size"];
const METRIC_WORDS = { revenue: "revenue", reviews: "reviews", installs: "installs", team_size: "team size", customers: "customers", downloads: "downloads", other: "other" };
export const MIN_FOR_BASE_RATE = 4;
export const ABANDONED_MONTHS = 18;
// A finding with this question prefix records a search for failed products (including one that found none).
export const FAILURE_SEARCH = /^Comparables \(failures\)/i;
export const COMPARABLES_FINDING = /^Comparables\b/i;

const ok = (events, action) => events.filter((e) => e.kind === "action" && e.action === action && e.lifecycle === "succeeded");

// Whole months from a YYYY-MM or YYYY-MM-DD date to today (YYYY-MM-DD).
export function monthsSince(date, today) {
  const [y, m] = String(date).split("-").map(Number), [ty, tm, td] = String(today).split("-").map(Number);
  const d = Number(String(date).split("-")[2] ?? 1);
  return (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0);
}

// The number words in a quoted excerpt: "12,000", "1.2M", "$3.4 million", "45k". A recorded number must appear in its
// excerpt, so every number traces to what the source says rather than to an estimate.
export function numbersIn(text) {
  const out = [];
  const re = /(\d[\d,]*(?:\.\d+)?)\s*(k|m|bn|b|thousand|million|billion)?\b/gi;
  for (const m of String(text ?? "").matchAll(re)) {
    const base = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    const mult = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
    out.push(base * mult);
  }
  return out;
}
export const numberInExcerpt = (value, excerpt) => numbersIn(excerpt).some((x) => Math.abs(x - value) <= Math.max(0.5, Math.abs(value) * 0.005));

// One record per product: the latest record_comparable for the same address (or, failing that, the same name).
export const comparableKey = (c) => { try { const u = new URL(c.url); return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "")).toLowerCase(); } catch { return String(c.name).toLowerCase().trim(); } };
export function comparablesFrom(events) {
  const byKey = new Map();
  for (const e of ok(events, "record_comparable")) {
    const c = { ...(e.payload?.request_echo ?? {}), id: e.id, recorded_at: e.ts, paying: Boolean(e.payload?.result?.paying) };
    byKey.set(comparableKey(c), c);
  }
  return [...byKey.values()];
}

// Is the step done? Something was recorded (a comparable, or a Comparables finding saying none were found), and a
// search for failed products is on record: a comparable found by a failure search, or a "Comparables (failures)"
// finding with the searches that were run.
export function stepState(events) {
  const comps = comparablesFrom(events);
  const findings = ok(events, "record_research").map((e) => String(e.payload?.request_echo?.question ?? ""));
  const anything = comps.length > 0 || findings.some((q) => COMPARABLES_FINDING.test(q));
  const failureSearch = comps.some((c) => c.found_by === "failure_search") || findings.some((q) => FAILURE_SEARCH.test(q));
  return { done: anything && failureSearch, anything, failure_search: failureSearch, count: comps.length };
}

const pct = (a, n) => Math.round((100 * a) / n);
// The base rate: how many comparables are still active, and how many show evidence of paying customers. Refused
// below MIN_FOR_BASE_RATE comparables.
export function baseRate(list) {
  const n = list.length;
  const count = (s) => list.filter((c) => c.status === s).length;
  const by = Object.fromEntries(STATUSES.map((s) => [s, count(s)]));
  const failed = by.shut_down + by.abandoned, paying = list.filter((c) => c.paying).length;
  const noFailures = n > 0 && failed === 0 ? "No failed comparables found, which may mean they were not findable." : null;
  if (n < MIN_FOR_BASE_RATE) {
    return { computed: false, n, by_status: by, failed, paying, no_failures_note: noFailures,
      reason: n === 0 ? "No base rate: no comparables were found." : `No base rate: only ${n} comparable${n === 1 ? " was" : "s were"} found, and at least ${MIN_FOR_BASE_RATE} are needed.` };
  }
  const parts = [];
  if (failed) parts.push(`${failed} failed (${[by.shut_down && `${by.shut_down} shut down`, by.abandoned && `${by.abandoned} abandoned`].filter(Boolean).join(", ")})`);
  if (by.acquired) parts.push(`${by.acquired} ${by.acquired === 1 ? "was" : "were"} acquired`);
  if (by.unknown) parts.push(`${by.unknown} unknown`);
  const sentence = `${by.active} of ${n} similar products are still active (${pct(by.active, n)}%), and ${paying} of ${n} show evidence of paying customers${parts.length ? `; ${parts.join(", ")}` : ""}.`;
  return { computed: true, n, active: by.active, paying, failed, by_status: by, active_pct: pct(by.active, n), paying_pct: pct(paying, n),
    poor: failed * 2 > n, sentence, no_failures_note: noFailures };
}

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const fmtNum = (v) => (Number.isInteger(v) ? v.toLocaleString("en-US") : String(v));
function numbersCell(c) {
  const nums = (c.numbers ?? []).map((x) => `${METRIC_WORDS[x.metric] === "other" ? x.label ?? "other" : METRIC_WORDS[x.metric]}: ${fmtNum(x.value)}${x.unit ? ` ${x.unit}` : ""} (${x.as_of})`);
  const missing = KEY_METRICS.filter((k) => !(c.numbers ?? []).some((x) => x.metric === k)).map((k) => METRIC_WORDS[k]);
  return [...nums, missing.length ? `missing: ${missing.join(", ")}` : null].filter(Boolean).join("; ");
}
function sourcesCell(c) {
  const links = [];
  if (c.status_source?.url) links.push(`[status](${c.status_source.url})`);
  if (c.last_update?.source?.url) links.push(`[last update](${c.last_update.source.url})`);
  if (c.launch_year?.source?.url) links.push(`[launch](${c.launch_year.source.url})`);
  for (const x of c.numbers ?? []) if (x.source?.url) links.push(`[${METRIC_WORDS[x.metric] ?? x.metric}](${x.source.url})`);
  if (c.paying_customers?.source?.url) links.push(`[paying](${c.paying_customers.source.url})`);
  return [...new Set(links)].join(", ") || "none";
}

// The report section: the base rate in one sentence, then the table.
export function comparablesSection(list, br = baseRate(list), state = null) {
  const out = ["## What happened to similar products", ""];
  out.push(br.computed ? `Base rate: ${br.sentence}` : br.reason);
  if (br.no_failures_note) out.push("", `${br.no_failures_note} This is not good news by itself.`);
  if (state && !state.failure_search) out.push("", "No search for failed products is on record, so this list may hold only survivors.");
  if (list.length) {
    out.push("", "| Product | Status | Launched | Known numbers | Sources |", "|---|---|---|---|---|");
    for (const c of list) out.push(`| [${cell(c.name)}](${c.url}) | ${STATUS_WORDS[c.status] ?? c.status}${c.status === "abandoned" && c.last_update?.date ? ` (last update ${c.last_update.date})` : ""} | ${c.launch_year?.value ?? "missing"} | ${cell(numbersCell(c))} | ${sourcesCell(c)} |`);
  }
  return out.join("\n");
}

// What the decision must say. Returns an error string, or null.
//   - with a base rate, the rationale states it as "<active> of <n>";
//   - with too few comparables, the rationale says so (mentions comparables or the base rate);
//   - PROCEED while most comparables failed must say what is different this time, citing findings.
export function decisionProblem({ outcome, rationale, different_this_time, different_refs }, br, findingIds) {
  if (!br) return null;
  if (br.computed) {
    if (!new RegExp(`\\b${br.active}\\s+(?:of|out of)\\s+${br.n}\\b`, "i").test(rationale ?? ""))
      return `state the base rate in the rationale, as "${br.active} of ${br.n} similar products are still active" (${br.sentence})`;
  } else if (!/comparable|base rate/i.test(rationale ?? "")) return `say in the rationale that there is no base rate (${br.reason})`;
  if (outcome === "PROCEED" && br.computed && br.poor) {
    if (!different_this_time || different_this_time.trim().length < 40)
      return `${br.failed} of ${br.n} similar products failed. PROCEED must say in different_this_time (at least 40 characters) what is different this time, citing findings in different_refs; otherwise choose VALIDATE CHEAPLY, PIVOT or REJECT`;
    const refs = (different_refs ?? []).map((r) => String(r).trim().toLowerCase()).filter((r) => r.length >= 8);
    const hits = refs.filter((r) => findingIds.some((id) => id.toLowerCase().startsWith(r)));
    if (!hits.length) return "different_this_time must cite at least one research finding of this venture in different_refs (its event id, at least 8 characters)";
  }
  return null;
}
