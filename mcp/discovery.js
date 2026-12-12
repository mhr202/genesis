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

// ---- the founder profile: hard limits and weights -------------------------------------------------------------
export const COMMITMENTS = { side: 8, part_time: 20, full_time: 40 }; // default hours a week
export const MODELS = ["commercial", "open_source", "either"];
export const AMBITIONS = ["income_soon", "side_income", "replace_salary", "big"];
export const RISKS = ["low", "medium", "high"];
export const CUSTOMERS = ["businesses", "consumers", "developers", "any"];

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
  if ((p.reach ?? []).some((r) => /client|industry|network|community|audience/i.test(r))) bump("reachable", 1.25);
  return w;
}

export const weightedScore = (screen, w) => {
  const max = SCREEN_CRITERIA.reduce((t, k) => t + 5 * w[k], 0);
  return Math.round((100 * SCREEN_CRITERIA.reduce((t, k) => t + (screen[k]?.score ?? 0) * w[k], 0)) / max);
};

// Hard limits: an idea the founder cannot afford, has no time for, or does not want is refused, not ranked low.
export function profileViolations(c, p) {
  if (!p) return [];
  const v = [];
  const hours = p.hours_per_week ?? COMMITMENTS[p.commitment] ?? null;
  if (p.budget_usd !== undefined && c.startup_cost_usd > p.budget_usd) v.push(`costs $${c.startup_cost_usd} to start; the budget is $${p.budget_usd}`);
  if (hours !== null && c.hours_per_week > hours) v.push(`needs ${c.hours_per_week} hours a week; the founder has ${hours}`);
  if (p.model && p.model !== "either" && c.model !== p.model) v.push(`is ${c.model === "open_source" ? "open source" : "a commercial business"}; the founder wants ${p.model === "open_source" ? "open source" : "a commercial business"}`);
  if (c.model === "open_source" && !(c.sustainability && c.sustainability.length >= 20)) v.push("is open source with no sustainability (how it pays its maintainers: sponsors, paid support, a hosted tier, dual licensing)");
  const wanted = p.customers ?? ["any"];
  if (!wanted.includes("any") && c.customer && !wanted.includes(c.customer)) v.push(`sells to ${c.customer}; the founder wants ${wanted.join(" or ")}`);
  return v;
}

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

// Check a candidate list against the venture's findings. Returns { errors, candidates } where candidates carry
// resolved signal ids, the generic flag, and (when screened) the total and rank.
export function checkCandidates({ stage, candidates }, findings, profile = null) {
  const weights = screenWeights(profile ?? {});
  const errors = [];
  const seen = new Map();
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
    const row = { ...c, signals, generic };
    if (profile) {
      for (const k of ["startup_cost_usd", "hours_per_week", "model", "customer", "revenue_path"]) if (c[k] === undefined || c[k] === null || c[k] === "") errors.push(`${where} is missing ${k}, which the founder profile needs`);
      for (const v of profileViolations(c, profile)) errors.push(`${where} ${v}`);
    }
    if (stage === "screened") {
      if (!c.screen) { errors.push(`${where} has no screen scores`); return row; }
      for (const k of SCREEN_CRITERIA) {
        const s = c.screen[k];
        if (!s) { errors.push(`${where} is missing the "${k}" score`); continue; }
        // A score may rest on any finding of the venture: "searched and found nothing" (unknown) is a reason for a
        // low score. Only an idea's signals must be evidence.
        for (const ref of s.refs ?? []) { const r = resolveSignal(ref, findings, { anyStatus: true }); if (r.error) errors.push(`${where} ${k}: ${r.error}`); }
      }
      row.total = SCREEN_CRITERIA.reduce((t, k) => t + (c.screen[k]?.score ?? 0), 0);
      row.score = weightedScore(c.screen, weights);
      if (c.decision === "keep") {
        if (signals.length < 2) errors.push(`${where} is kept on ${signals.length} signal; a kept idea needs at least two distinct signals`);
        const current = signals.some((id) => findings.find((f) => f.id === id)?.temporal === "current");
        if (signals.length && !current) errors.push(`${where} is kept with no current signal; at least one must hold today`);
      }
      if (c.decision === "keep" && generic && !(c.generic_reason && c.generic_reason.length >= 20))
        errors.push(`${where} is flagged as generic (${generic}); cut it, or keep it with generic_reason saying which signals make this version specific`);
      if (!c.decision) errors.push(`${where} needs decision "keep" or "cut"`);
      if (c.decision === "cut" && !c.cut_reason) errors.push(`${where} is cut without a cut_reason`);
    }
    return row;
  });
  if (stage === "screened") {
    const kept = out.filter((c) => c.decision === "keep");
    if (kept.length === 0) errors.push("a screened list must keep at least one candidate");
    if (kept.length > 5) errors.push(`${kept.length} candidates are kept; keep at most 5`);
    out.sort((a, b) => (b.decision === "keep") - (a.decision === "keep") || (b.score ?? 0) - (a.score ?? 0));
    out.forEach((c, i) => { c.rank = i + 1; });
  }
  return { errors, candidates: out, weights };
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
