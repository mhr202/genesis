// Reads data lookups back from a venture's events: one row per lookup (measured, failed or refused), the paid
// total, the best measured search volume for goal math, and the report's "Measured data" section. Pure functions
// over events, shared by the action server and the verdict card.
import * as P from "./providers/index.js";

// Refusals happen before anything is sent; failures happen at the provider.
const REFUSAL = /^(QUERY_REFUSED|NO_CONSENT|ALLOWANCE|SPEND_CAP|PAID_REFUSED|PROVIDER_OFF|INVALID|PROFILE_NOT_READY|NO_VENTURE|UNAUTHORIZED|IDENTITY_MISMATCH)\b/;
const titleOf = (name) => P.get(name)?.title ?? name;
const money = (n) => `$${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)}`;

export function lookupRows(events) {
  const attempts = new Map(events.filter((e) => e.kind === "action" && e.action === "data_lookup" && e.lifecycle === "attempted").map((e) => [e.id, e]));
  const rows = [];
  for (const e of events) {
    if (e.kind !== "action" || e.action !== "data_lookup" || !["succeeded", "failed"].includes(e.lifecycle)) continue;
    const req = attempts.get(e.causation_id)?.payload?.request ?? {};
    const r = e.lifecycle === "succeeded" ? e.payload?.result ?? {} : {};
    const provider = r.provider ?? req.provider ?? null, query = r.query ?? req.query ?? {};
    const error = e.lifecycle === "failed" ? String(e.payload?.error ?? "failed") : r.ok === false ? String(r.error ?? "failed") : null;
    rows.push({
      lookup_id: e.id, at: e.ts, date: r.retrieved_at ?? String(e.ts).slice(0, 10), provider, title: titleOf(provider), paid: Boolean(P.get(provider)?.paid),
      terms: Array.isArray(query.terms) ? query.terms : [], country: query.country ?? null, site: query.site ?? null,
      outcome: error ? (REFUSAL.test(error) ? "refused" : "failed") : "measured",
      summary: error ? null : r.summary ?? null, values: error ? null : r.values ?? null, source_url: r.source_url ?? null,
      cost_usd: Number(r.cost_usd) || 0, cost_basis: r.cost_basis ?? null, cached: Boolean(r.cached), error,
    });
  }
  return rows;
}

// Paid money spent on lookups: the providers' reported cost, plus the estimate for any call whose charge is unknown.
export const paidUsed = (rows) => Math.round(rows.filter((r) => r.paid).reduce((t, r) => t + r.cost_usd, 0) * 1e6) / 1e6;

// The largest measured monthly search volume, for goal math. Null when nothing was measured.
export function bestSearchVolume(rows) {
  let best = null;
  for (const r of rows) {
    if (r.outcome !== "measured" || !Array.isArray(r.values?.keywords)) continue;
    for (const k of r.values.keywords) {
      if (Number.isFinite(k.searches_per_month) && (!best || k.searches_per_month > best.searches_per_month))
        best = { keyword: k.keyword, searches_per_month: k.searches_per_month, country: r.values.country ?? null, provider: r.title, date: r.date, lookup_id: r.lookup_id };
    }
  }
  return best;
}

const lookupLabel = (r) => `${r.terms.map((t) => `"${t}"`).join(", ") || "(no terms)"}${r.country ? ` (${r.country})` : ""}${r.site && r.site !== "stackoverflow" ? ` on ${r.site}` : ""}`;
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

// The report's "Measured data" section, in Markdown.
export function measuredSection(rows, { allowance_usd = null } = {}) {
  const measured = rows.filter((r) => r.outcome === "measured"), failed = rows.filter((r) => r.outcome === "failed" || (r.outcome === "measured" && r.error));
  const refused = rows.filter((r) => r.outcome === "refused");
  const out = ["## Measured data", ""];
  if (!rows.length) { out.push("No data lookups were made for this venture."); return out.join("\n"); }
  if (measured.length) {
    out.push("| Lookup | Source | What it measured | Date | Cost |", "|---|---|---|---|---|");
    for (const r of measured) out.push(`| ${cell(lookupLabel(r))} | ${cell(r.title)} | ${cell(r.summary)} | ${r.date} | ${r.paid ? `${money(r.cost_usd)}${r.cached ? " (repeat, not charged)" : ""}` : "free"} |`);
  } else out.push("No lookup returned a measurement.");
  for (const r of rows.filter((x) => x.outcome === "failed")) out.push("", `Failed: ${r.title}, ${lookupLabel(r)}, on ${r.date}: ${r.error.replace(/^LOOKUP_FAILED: /, "")}${r.paid && r.cost_usd ? ` (${money(r.cost_usd)} counted against the allowance)` : ""}`);
  if (refused.length) out.push("", `Refused before anything was sent: ${refused.length} lookup${refused.length === 1 ? "" : "s"} (${[...new Set(refused.map((r) => r.error.split(":")[0]))].join(", ")}).`);
  const paid = rows.filter((r) => r.paid && r.cost_usd);
  if (paid.length || allowance_usd) out.push("", `Paid lookups: ${money(paidUsed(rows))} spent${allowance_usd ? ` of the ${money(allowance_usd)} allowance` : ""}.`);
  return out.join("\n");
}
