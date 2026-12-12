// Discovery (/genesis:discover): ideas for a founder who has none. The rules here are the deterministic part:
// every candidate idea must cite recorded evidence (a "signal": a research finding with a retrieved source), generic
// ideas are flagged, and the screen's total is computed here, not by a model. Pure functions; actions.js records.

// Ideas a model produces when asked for "a business idea" with nothing to anchor it. A candidate that matches is
// flagged as generic and cannot be kept on the shortlist without a stated reason tied to its signals.
export const GENERIC_PATTERNS = [
  [/\b(ai|gpt|chatgpt)[- ]?(powered |based )?(newsletter|writing assistant|content generator|chatbot)\b/i, "AI newsletter, writer or chatbot"],
  [/\bchatgpt wrapper\b|\bwrapper (around|for) (chatgpt|gpt|an? llm)\b/i, "a thin wrapper around a chat model"],
  [/\b(productivity|habit|to-?do|note[- ]taking|meditation|fitness|workout|meal[- ]?plan(ning)?|recipe|dating|budget(ing)?) app\b/i, "a consumer app in a crowded category"],
  [/\bsocial (network|media platform) for\b/i, "a social network for a niche"],
  [/\buber for\b|\bairbnb for\b|\bnetflix for\b|\btinder for\b/i, "an X-for-Y clone"],
  [/\bdrop-?shipping\b|\bprint[- ]on[- ]demand\b/i, "dropshipping or print on demand"],
  [/\b(course|coaching|ebook) (on|about) (how to )?(make money|get rich|passive income|side hustles?)\b/i, "a make-money-online course"],
  [/\b(crypto|nft|web3|blockchain)\b/i, "crypto, NFTs or web3"],
  [/\bnotion templates?\b(?! for)/i, "a generic Notion template"],
  [/\bmarketplace (connecting|for) (freelancers|buyers and sellers)\b/i, "a two-sided marketplace with no supply"],
];

export const SCREEN_CRITERIA = ["pays", "fit", "deliverable", "reachable", "speed", "size", "moat"];
export const SCREEN_LABELS = {
  pays: "evidence that buyers already pay for this (open source: that users fund or pay for something like it)",
  fit: "fit with the founder's field, reach, skills and constraints",
  deliverable: "the agents can produce and deliver it, with upkeep the founder's hours allow",
  reachable: "the buyers or users can be named and reached",
  speed: "time to a first payment (open source: to first real users)",
  size: "how big it can get, from market-size and spending signals",
  moat: "how hard it is to copy once it works",
};

// ---- the founder profile: required answers, conflicts, hard limits and weights ---------------------------------
export const COMMITMENTS = { side: 8, part_time: 20, full_time: 40 }; // default hours a week
export const MODELS = ["commercial", "open_source", "either"];
export const AMBITIONS = ["income_soon", "side_income", "replace_salary", "big"];
export const RISKS = ["low", "medium", "high"];
export const CUSTOMERS = ["businesses", "consumers", "developers", "any"];
export const BUSINESS_TYPES = ["software", "service", "information", "any"];
export const SKILLS = ["software", "writing", "design", "sales", "marketing", "data", "finance", "teaching", "operations", "domain_expertise"];
// Things a founder can rule out. An idea says which of these it involves; "nothing" rules nothing out.
export const WONT_DO = ["nothing", "selling", "calls", "physical_goods", "on_call_support", "public_content", "travel", "licensed_work"];
export const WONT_DO_LABELS = { selling: "selling or sales outreach", calls: "phone or video calls", physical_goods: "physical goods", on_call_support: "on-call support", public_content: "posting content in public", travel: "travel", licensed_work: "work that needs a licence" };
const KIND_TYPE = { tool: "software", software: "software", service: "service", information: "information", other: "other" };
const TYPE_LABELS = { software: "software", service: "a service", information: "an information product", other: "another kind of business" };
const AMBITION_LABELS = { income_soon: "income within 30 days", side_income: "steady side income", replace_salary: "replacing a salary", big: "something that could get big" };
const COMMITMENT_LABELS = { side: "a side hustle (a few hours a week)", part_time: "part-time hours", full_time: "full-time hours" };
const fmt$ = (n) => `$${Math.round(n).toLocaleString("en-US")}`;
export const noAudience = (p) => !(p.reach ?? []).length || (p.reach ?? []).every((r) => /\b(nobody|no one|none|no audience|nobody yet)\b/i.test(r));

// Combinations that rarely work together, checked in code before any research. Each names the one constraint that
// would help most to relax.
export function profileConflicts(p) {
  const c = [];
  const side = p.commitment === "side" || p.commitment === "part_time", none = noAudience(p);
  const wont = new Set(p.wont_do ?? []);
  if (p.ambition === "income_soon" && none && side)
    c.push({ id: "quick_income_no_audience_part_time", message: `Income within 30 days, with no audience and ${COMMITMENT_LABELS[p.commitment]}, rarely works: without people who already know you, a first sale usually takes longer than a month to earn.`,
      relax: { constraint: "the 30-day income timeline", field: "ambition", suggestion: "aim for steady side income over three to six months" } });
  if (p.ambition === "income_soon" && p.model === "open_source")
    c.push({ id: "quick_income_open_source", message: "Income within 30 days from an open-source project rarely works: users come first, and sponsors or paid tiers follow months later.",
      relax: { constraint: "the 30-day income timeline", field: "ambition", suggestion: "aim for steady side income, or allow a commercial business" } });
  if (p.ambition === "big" && p.commitment === "side")
    c.push({ id: "big_on_side_hours", message: "Something that could get big, on a few hours a week, rarely works: growth needs time you won't have.",
      relax: { constraint: "the hours you can give", field: "commitment", suggestion: "commit part-time hours or more" } });
  if (p.ambition === "replace_salary" && p.commitment === "side")
    c.push({ id: "salary_on_side_hours", message: "Replacing a salary on a few hours a week rarely works.",
      relax: { constraint: "the hours you can give", field: "commitment", suggestion: "commit part-time hours or more" } });
  if (wont.has("selling") && none)
    c.push({ id: "no_selling_no_audience", message: "Ruling out selling, with no audience, leaves no way to reach buyers.",
      relax: { constraint: "not selling", field: "wont_do", suggestion: "allow some selling, such as personal emails to named buyers" } });
  if (p.ambition === "big" && p.risk === "low" && (p.budget_usd ?? 0) < 500)
    c.push({ id: "big_low_risk_no_budget", message: "Something that could get big, at low risk and with under $500, rarely works: bigger ideas need some money at risk before they pay.",
      relax: { constraint: "the budget", field: "budget_usd", suggestion: "allow a budget of at least $500" } });
  return c;
}
// The constraint that, relaxed, removes the most conflicts.
export function relaxFirst(conflicts) {
  const n = new Map();
  for (const c of conflicts) n.set(c.relax.constraint, (n.get(c.relax.constraint) ?? 0) + 1);
  const best = [...n.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? conflicts.find((c) => c.relax.constraint === best[0]).relax : null;
}

// How much each criterion counts for this founder. Everything starts at 1; the profile moves the weights, so a
// side hustle and a venture-scale ambition rank the same ideas differently.
export function screenWeights(p = {}) {
  const w = Object.fromEntries(SCREEN_CRITERIA.map((k) => [k, 1]));
  const bump = (k, f) => { w[k] = Math.round(w[k] * f * 100) / 100; };
  if (p.commitment === "side" || p.commitment === "part_time") { bump("speed", 1.5); bump("deliverable", 1.5); bump("size", 0.5); }
  if (p.commitment === "full_time") { bump("pays", 1.5); bump("size", 1.25); }
  if (p.ambition === "income_soon") { bump("speed", 2); bump("pays", 1.5); bump("moat", 0.5); }
  if (p.ambition === "side_income") { bump("deliverable", 1.25); }
  if (p.ambition === "replace_salary") { bump("pays", 1.5); bump("size", 1.25); }
  if (p.ambition === "big") { bump("size", 2); bump("moat", 1.5); bump("speed", 0.75); }
  if (p.risk === "low") { bump("pays", 1.5); }
  if (p.risk === "high") { bump("size", 1.25); }
  if (!noAudience(p) && (p.reach ?? []).some((r) => /client|industry|network|community|audience/i.test(r))) bump("reachable", 1.25);
  return w;
}

export const weightedScore = (screen, w) => {
  const max = SCREEN_CRITERIA.reduce((t, k) => t + 5 * w[k], 0);
  return Math.round((100 * SCREEN_CRITERIA.reduce((t, k) => t + (screen[k]?.score ?? 0) * w[k], 0)) / max);
};

// Hard filters: an idea the founder cannot afford, has no time for, does not want, or lacks the skills for is
// filtered out before any research, with its reasons. Each reason names its constraint and what would let it fit.
export function profileViolations(c, p) {
  if (!p) return [];
  const v = [];
  const add = (constraint, text, change) => v.push({ constraint, text, change });
  const hours = p.hours_per_week ?? COMMITMENTS[p.commitment] ?? null;
  if (p.budget_usd !== undefined && c.startup_cost_usd > p.budget_usd) add("budget", `costs ${fmt$(c.startup_cost_usd)} to start, over the ${fmt$(p.budget_usd)} budget`, `a budget of ${fmt$(c.startup_cost_usd)}`);
  if (hours !== null && c.hours_per_week > hours) add("hours", `needs ${c.hours_per_week} hours a week, more than the ${hours} available`, `${c.hours_per_week} hours a week`);
  if (p.model && p.model !== "either" && c.model && c.model !== p.model) add("model", `is ${c.model === "open_source" ? "open source" : "a commercial business"}, not ${p.model === "open_source" ? "open source" : "a commercial business"}`, `allowing ${c.model === "open_source" ? "open source" : "a commercial business"}`);
  if (c.model === "open_source" && !(c.sustainability && c.sustainability.length >= 20)) add("sustainability", "is open source with no way to pay its maintainers", "a sponsor, support or hosted-tier plan");
  const wanted = p.customers ?? ["any"];
  if (!wanted.includes("any") && c.customer && !wanted.includes(c.customer)) add("customer", `sells to ${c.customer}, not ${wanted.join(" or ")}`, `allowing ${c.customer} as customers`);
  const types = p.business_types ?? ["any"], type = KIND_TYPE[c.kind] ?? "other";
  if (!types.includes("any") && c.kind && !types.includes(type)) add("business_type", `is ${TYPE_LABELS[type]}, not ${types.map((t) => TYPE_LABELS[t]).join(" or ")}`, `allowing ${TYPE_LABELS[type]}`);
  const wont = new Set((p.wont_do ?? []).filter((x) => x !== "nothing"));
  for (const x of c.involves ?? []) if (wont.has(x)) add(`wont_do:${x}`, `involves ${WONT_DO_LABELS[x] ?? x}, which is ruled out`, `allowing ${WONT_DO_LABELS[x] ?? x}`);
  const have = new Set(p.skills ?? []);
  for (const k of c.skills_required ?? []) if (!have.has(k)) add(`skills:${k}`, `needs ${k.replace(/_/g, " ")} skills, which are not in the profile`, `${k.replace(/_/g, " ")} skills, learned or brought in through a partner`);
  return v;
}
const CONSTRAINT_LABEL = (k, p) => k === "budget" ? `the ${fmt$(p.budget_usd)} budget` : k === "hours" ? `the ${p.hours_per_week ?? COMMITMENTS[p.commitment]} hours a week` : k === "model" ? `the choice of ${p.model === "open_source" ? "open source" : "a commercial business"}`
  : k === "customer" ? `selling only to ${(p.customers ?? []).join(" or ")}` : k === "business_type" ? `${(p.business_types ?? []).map((t) => TYPE_LABELS[t]).join(" or ")} only` : k === "sustainability" ? "a way to pay open-source maintainers"
  : k.startsWith("wont_do:") ? `not ${WONT_DO_LABELS[k.slice(8)] ?? k.slice(8)}` : k.startsWith("skills:") ? `the skills you have (no ${k.slice(7).replace(/_/g, " ")})` : k;

export const genericFlag = (c) => {
  const text = `${c.title ?? ""} ${c.offer ?? ""}`;
  for (const [re, label] of GENERIC_PATTERNS) if (re.test(text)) return label;
  return null;
};

// Resolve a cited id (a full event id, or a unique prefix of at least 8 characters, as reports cite them) to a
// signal: a succeeded record_research in this venture with status supported or contradicted (evidence, not a gap).
export function resolveSignal(ref, findings, { anyStatus = false } = {}) {
  const r = String(ref).trim().toLowerCase();
  if (r.length < 8) return { error: `"${ref}" is too short; cite at least 8 characters of the event id` };
  const hits = findings.filter((f) => f.id.toLowerCase().startsWith(r));
  if (hits.length === 0) return { error: `"${ref}" matches no research finding in this venture` };
  if (hits.length > 1) return { error: `"${ref}" matches ${hits.length} findings; cite more of the id` };
  const f = hits[0];
  if (!anyStatus && !["supported", "contradicted"].includes(f.status)) return { error: `"${ref}" is a finding with status ${f.status}, not evidence; a signal must be supported or contradicted with a source` };
  return { id: f.id };
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// The signal type an idea comes from: the kind of its first cited signal ("Signal (spending|forced|voice): ...").
export const signalType = (finding) => (/^\s*signal\s*\((spending|forced|voice)\)/i.exec(finding?.question ?? "")?.[1] ?? "other").toLowerCase();
const TYPE_WORDS = { spending: "spending", forced: "forced-demand", voice: "buyer-voice", other: "other" };
export const MAX_FINALISTS = 3;
const REQUIRED_WITH_PROFILE = ["startup_cost_usd", "hours_per_week", "model", "customer", "revenue_path", "kind", "involves", "skills_required"];

// Check a candidate list against the venture's findings and the founder profile.
//  - generated: every idea must cite real signals; ideas that break the profile are FILTERED (listed with reasons,
//    never dropped and never researched).
//  - screened: every idea that passed the filters needs its screen scores and an incumbent check. The server, not the
//    model, then picks the finalists: highest score first, at most one per signal type unless the other types have
//    nothing that passed, at most three. Ideas an incumbent already offers free or built in never go on.
// Returns { errors, candidates, weights, finalists, balance, summary }.
export function checkCandidates({ stage, candidates }, findings, profile = null) {
  const weights = screenWeights(profile ?? {});
  const errors = [];
  const seen = new Map();
  const byId = new Map(findings.map((f) => [f.id, f]));
  const out = candidates.map((c) => {
    const where = `${c.id} ("${c.title}")`;
    const key = norm(c.title);
    if (seen.has(key)) errors.push(`${where} repeats ${seen.get(key)}`);
    seen.set(key, c.id);
    const signals = [];
    for (const ref of c.signals) {
      const r = resolveSignal(ref, findings);
      if (r.error) errors.push(`${where}: ${r.error}`); else if (!signals.includes(r.id)) signals.push(r.id);
    }
    const generic = genericFlag(c);
    const row = { ...c, signals, generic, signal_type: signalType(byId.get(signals[0])) };
    delete row.decision; delete row.total;
    if (profile) {
      for (const k of REQUIRED_WITH_PROFILE) if (c[k] === undefined || c[k] === null || c[k] === "") errors.push(`${where} is missing ${k}, which the founder profile needs`);
      const v = profileViolations(c, profile);
      if (v.length) { row.status = "filtered"; row.filtered = v; row.reason = `Does not fit: it ${v.map((x) => x.text).join("; it ")}.`; }
    }
    if (stage === "screened" && row.status !== "filtered") {
      if (!c.screen) { errors.push(`${where} has no screen scores`); return row; }
      for (const k of SCREEN_CRITERIA) {
        const s = c.screen[k];
        if (!s) { errors.push(`${where} is missing the "${k}" score`); continue; }
        // A score may rest on any finding of the venture: "searched and found nothing" (unknown) is a reason for a
        // low score. Only an idea's signals must be evidence.
        for (const ref of s.refs ?? []) { const r = resolveSignal(ref, findings, { anyStatus: true }); if (r.error) errors.push(`${where} ${k}: ${r.error}`); }
      }
      row.score = weightedScore(c.screen, weights);
      // The incumbent check: one recorded lookup per idea that passed the filters.
      if (!c.incumbent) errors.push(`${where} has no incumbent check; record one finding per idea ("Incumbent (${c.id}): ...") and pass its id with what was found`);
      else {
        const r = resolveSignal(c.incumbent.ref, findings, { anyStatus: true });
        if (r.error) errors.push(`${where} incumbent: ${r.error}`);
        else if (!new RegExp(`^\\s*incumbent\\s*\\(${c.id}\\)`, "i").test(byId.get(r.id)?.question ?? "")) errors.push(`${where} incumbent: the finding cited is not an incumbent check for ${c.id} (its question must start "Incumbent (${c.id}):")`);
        else row.incumbent = { ...c.incumbent, ref: r.id };
      }
      if (row.incumbent && ["free", "built_in"].includes(row.incumbent.offered)) { row.status = "incumbent"; row.reason = `An incumbent or the platform owner already offers this ${row.incumbent.offered === "free" ? "free" : "built in"}${row.incumbent.who ? ` (${row.incumbent.who})` : ""}.`; }
      else if (c.critic_fatal) { row.status = "fatal"; row.reason = `The critic found a fatal problem: ${c.critic_reason ?? "see the critique"}.`; if (!c.critic_reason) errors.push(`${where} is marked critic_fatal without critic_reason`); }
      else if (generic && !(c.generic_reason && c.generic_reason.length >= 20)) { row.status = "generic"; row.reason = `It is a generic idea (${generic}) with nothing specific to this founder.`; }
      else if (signals.length < 2 || !signals.some((id) => byId.get(id)?.temporal === "current")) { row.status = "thin"; row.reason = signals.length < 2 ? "It rests on a single signal; a finalist needs two." : "None of its signals holds today."; }
      else row.status = "eligible";
    }
    return row;
  });
  let finalists = [], balance = null;
  if (stage === "screened" && !errors.length) {
    const eligible = out.filter((c) => c.status === "eligible").sort((a, b) => b.score - a.score);
    const naive = eligible.slice(0, MAX_FINALISTS);
    const taken = new Set();
    for (const c of eligible) if (finalists.length < MAX_FINALISTS && !taken.has(c.signal_type)) { finalists.push(c); taken.add(c.signal_type); }
    // The cap lifts only when every eligible idea comes from one signal type: the other types produced nothing that
    // passed screening.
    if (new Set(eligible.map((c) => c.signal_type)).size === 1)
      for (const c of eligible) if (finalists.length < MAX_FINALISTS && !finalists.includes(c)) finalists.push(c);
    const dropped = naive.filter((c) => !finalists.includes(c)), added = finalists.filter((c) => !naive.includes(c));
    const q = (xs) => xs.map((c) => `"${c.title}"`).join(" and ");
    if (dropped.length) balance = { applied: true, note: `One finalist per signal type changed the result: ${q(dropped)} scored high enough to be ${dropped.length === 1 ? "a finalist" : "finalists"} but came from the same signal type as a higher-scoring finalist${added.length ? `, so ${q(added)} took the place` : ""}.` };
    else if (finalists.filter((c) => c.signal_type === finalists[0]?.signal_type).length > 1) balance = { applied: false, note: `More than one finalist comes from ${TYPE_WORDS[finalists[0].signal_type]} signals because no idea from the other signal types passed screening.` };
    for (const c of out) {
      if (finalists.includes(c)) { c.status = "finalist"; c.decision = "keep"; c.reason = null; }
      else { c.decision = "cut"; if (c.status === "eligible") c.reason = dropped.includes(c) ? `Another ${TYPE_WORDS[c.signal_type]}-signal idea is already a finalist; one finalist per signal type.` : "It scored below the finalists."; }
    }
    out.sort((a, b) => (b.status === "finalist") - (a.status === "finalist") || (b.score ?? -1) - (a.score ?? -1));
    out.forEach((c, i) => { c.rank = i + 1; });
  }
  return { errors, candidates: out, weights, finalists: finalists.map((c) => c.id), balance, summary: profile ? fitSummary(out, profile, stage) : null };
}

// The honest ending: does anything fit? If not, say so first, name the constraint that blocked the most ideas, show
// the closest idea clearly labelled as not fitting, and what the founder could change. Plain sentences, no ids.
export function fitSummary(list, profile, stage) {
  const filtered = list.filter((c) => c.status === "filtered");
  const fits = stage === "screened" ? list.filter((c) => c.status === "finalist") : list.filter((c) => c.status !== "filtered");
  const tally = new Map();
  for (const c of filtered) for (const k of new Set(c.filtered.map((v) => v.constraint))) tally.set(k, (tally.get(k) ?? 0) + 1);
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked[0] ? { constraint: CONSTRAINT_LABEL(ranked[0][0], profile), key: ranked[0][0], ideas_blocked: ranked[0][1] } : null;
  const closestRow = [...filtered].sort((a, b) => a.filtered.length - b.filtered.length || (a.startup_cost_usd ?? 0) - (b.startup_cost_usd ?? 0))[0] ?? null;
  const closest = closestRow ? { title: closestRow.title, fits: false, breaks: closestRow.filtered.map((v) => v.text), change: closestRow.filtered.map((v) => v.change) } : null;
  const incumbents = list.filter((c) => c.status === "incumbent").length;
  const nothing = fits.length === 0;
  const lines = [];
  if (nothing) {
    lines.push("Nothing fits your stated constraints.");
    if (top) lines.push(`The constraint that blocked the most ideas is ${top.constraint} (${top.ideas_blocked} of ${list.length}).`);
    if (incumbents) lines.push(`${incumbents} more ${incumbents === 1 ? "idea is" : "ideas are"} already offered free or built in by an incumbent.`);
    if (closest) lines.push(`Closest, but it does not fit: "${closest.title}". It ${closest.breaks.join("; it ")}. It would fit with ${closest.change.join(" and ")}.`);
    lines.push(top ? `Rerun discovery with ${top.constraint} relaxed, or narrow it to one field you know best.` : "Rerun discovery narrowed to one field you know best.");
  } else if (top) lines.push(`${fits.length} ${fits.length === 1 ? "idea fits" : "ideas fit"}. ${filtered.length} did not fit your constraints; most were blocked by ${top.constraint}.`);
  return { nothing_fits: nothing, fits: fits.length, filtered: filtered.length, incumbent_offered: incumbents, top_blocker: top, blockers: ranked.map(([k, n]) => ({ constraint: CONSTRAINT_LABEL(k, profile), ideas_blocked: n })), closest, message: lines.join(" ") };
}

// Word-set overlap between two idea titles+offers (Jaccard on words of four letters or more). Used by the
// benchmark to show that different founder profiles get different ideas.
export function overlap(a, b) {
  const words = (c) => new Set(norm(`${c.title} ${c.offer}`).split(" ").filter((w) => w.length >= 4));
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / (A.size + B.size - n);
}
