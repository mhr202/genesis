// Opportunity scoring (ADR-020). Pure functions, no I/O: the MCP layer tells it what each cited event is.
//
// A criterion is either known (a 0-5 score resting on at least one recorded finding) or not known (never researched,
// with what would settle it). Only known criteria count: the score is the share of the points available on them. A
// question that was researched and came back empty is known, and scored low where the absence is bad news.
// A score is shown only with enough coverage (MIN_KNOWN criteria and the three REQUIRED groups); otherwise the line
// says there is not enough evidence and names what is missing.

export const CRITERIA = [
  "customer_pain",
  "demand_evidence",
  "entrenched_incumbents",
  "paying_market_proof",
  "differentiation",
  "willingness_to_pay",
  "customer_acquisition_feasibility",
  "distribution_channels",
  "unit_economics",
  "technical_feasibility",
  "operational_complexity",
  "regulatory_legal_risks",
  "time_to_validation",
  "defensibility",
];

// The 13 criteria of the first scale (until 0.9.0). Old evaluations keep them and are shown as "old scale".
export const CRITERIA_V1 = [
  "customer_pain", "demand_evidence", "competitive_landscape", "differentiation", "willingness_to_pay",
  "customer_acquisition_feasibility", "distribution_channels", "unit_economics", "technical_feasibility",
  "operational_complexity", "regulatory_legal_risks", "time_to_validation", "defensibility",
];

// Scored as quality, so 5 is good: none entrenched, simple to run, clean regulation.
export const INVERTED = ["entrenched_incumbents", "operational_complexity", "regulatory_legal_risks"];

export const MIN_KNOWN = 7;
export const REQUIRED_GROUPS = [
  { label: "demand_evidence", any: ["demand_evidence"] },
  { label: "willingness_to_pay or paying_market_proof", any: ["willingness_to_pay", "paying_market_proof"] },
  { label: "customer_acquisition_feasibility or distribution_channels", any: ["customer_acquisition_feasibility", "distribution_channels"] },
];

// Where searching and finding nothing is bad news. A criterion here that rests only on "searched, none found"
// findings scores at most SEARCHED_NONE_MAX. Elsewhere (no regulation found, no entrenched incumbent found) an empty
// search can be good news, so it is left to the evaluator.
export const ABSENCE_IS_BAD = ["customer_pain", "demand_evidence", "willingness_to_pay", "paying_market_proof", "customer_acquisition_feasibility", "distribution_channels"];
export const SEARCHED_NONE_MAX = 1;

// willingness_to_pay: what the evidence is, and the most it can score.
export const WTP_BASIS = {
  direct: 5,          // this offer: a pre-sale, deposit, signed commitment or paid pilot
  same_offer: 4,      // the same offer bought by the same kind of buyer at a comparable price, from someone else
  substitute: 3,      // comparable buyers paying comparable prices for close substitutes
  searched_none: 1,   // searched for payment evidence and found none
};

export const THRESHOLDS = { proceed: 60, validate: 45, pivot: 30, proceed_wtp: 4, proceed_reach: 4 };
export const BANDS = ["PROCEED", "VALIDATE CHEAPLY", "PIVOT", "REJECT", "NOT ENOUGH EVIDENCE"];

export const SCORE_NOTE = "This score rates the idea on the evidence found. It does not predict the outcome, which also depends on the founder's reach and execution.";
export const SCORE_NOTE_SHORT = "Rates the evidence, not the outcome";

const isKnown = (c) => !!c && typeof c === "object" && c.known !== false;

// criteria: { name: {score, evidence_refs, basis?} | {known: false, missing} }.
// refKind(ref) → "evidence" (a supported or contradicted finding, a comparable, a measured lookup),
// "searched_none" (a finding recording a search that found nothing), or null (not an event of this venture).
// Without refKind every ref is treated as evidence (pure tests).
export function checkCriteria(criteria, { refKind = () => "evidence", names = CRITERIA } = {}) {
  const errors = [];
  if (!criteria || typeof criteria !== "object") return { errors: [`criteria object required with all ${names.length} criteria`] };
  for (const name of Object.keys(criteria)) if (!names.includes(name)) errors.push(`criteria.${name} is not a criterion (the ${names.length} are: ${names.join(", ")})`);
  for (const name of names) {
    const c = criteria[name];
    if (!c || typeof c !== "object") { errors.push(`criteria.${name} required: a score with evidence_refs, or {known: false, missing}`); continue; }
    if (!isKnown(c)) {
      if (typeof c.missing !== "string" || c.missing.trim().length < 10) errors.push(`criteria.${name} is not known: say in missing (10+ characters) what research would settle it`);
      continue;
    }
    if (typeof c.score !== "number" || !Number.isInteger(c.score) || c.score < 0 || c.score > 5) { errors.push(`criteria.${name}.score must be an integer 0-5`); continue; }
    const refs = Array.isArray(c.evidence_refs) ? c.evidence_refs.filter((r) => typeof r === "string" && r.trim()) : [];
    if (refs.length === 0) { errors.push(`criteria.${name} has a score but cites no finding. Cite the findings it rests on, or record it as {known: false, missing} (only a question that was never researched is not known)`); continue; }
    const kinds = refs.map((r) => refKind(r));
    const bad = refs.filter((_, i) => !kinds[i]);
    if (bad.length) { errors.push(`criteria.${name} cites ids that are not findings, comparables or lookups of this venture: ${bad.join(", ")}`); continue; }
    const onlySearchedNone = kinds.every((k) => k === "searched_none");
    if (onlySearchedNone && ABSENCE_IS_BAD.includes(name) && c.score > SEARCHED_NONE_MAX)
      errors.push(`criteria.${name} rests only on findings where the search found nothing (${refs.join(", ")}). That is known and bad: score it 0 or ${SEARCHED_NONE_MAX}`);
    if (name === "willingness_to_pay") {
      if (!Object.keys(WTP_BASIS).includes(c.basis)) errors.push(`criteria.willingness_to_pay needs basis: ${Object.entries(WTP_BASIS).map(([b, m]) => `${b} (max ${m})`).join(", ")}`);
      else {
        const cap = onlySearchedNone ? Math.min(WTP_BASIS[c.basis], WTP_BASIS.searched_none) : WTP_BASIS[c.basis];
        if (c.score > cap) errors.push(`criteria.willingness_to_pay scores ${c.score} on basis ${c.basis}, whose maximum is ${cap}. 5 needs direct evidence (a pre-sale or signed commitment); substitutes score at most 3`);
        if (c.basis === "searched_none" && !onlySearchedNone) errors.push("criteria.willingness_to_pay basis searched_none must cite only findings where the search found nothing");
      }
    } else if (c.basis !== undefined) errors.push(`criteria.${name}.basis applies to willingness_to_pay only`);
  }
  // One piece of evidence counts once for payment: a finding cited for willingness_to_pay (this buyer, this price)
  // may not also be cited for paying_market_proof (the market pays anyone at all), or the same competitor list
  // would earn up to 9 points by itself.
  const refsOf = (n) => (criteria[n] && criteria[n].known !== false && Array.isArray(criteria[n].evidence_refs) ? criteria[n].evidence_refs : []);
  const shared = refsOf("willingness_to_pay").filter((r) => refsOf("paying_market_proof").includes(r));
  if (shared.length) errors.push(`willingness_to_pay and paying_market_proof cite the same findings (${shared.join(", ")}). Each finding counts once for payment: cite it under the one it shows (this buyer paying this price, or the market having paying customers at all)`);
  return { errors };
}

// The score and its coverage, from a (checked) criteria object.
export function scoreView(criteria, names = CRITERIA) {
  const known = names.filter((n) => isKnown(criteria?.[n]) && Number.isInteger(criteria[n].score));
  const not_known = names.filter((n) => !known.includes(n)).map((n) => ({ criterion: n, missing: String(criteria?.[n]?.missing ?? "") }));
  const points = known.reduce((s, n) => s + criteria[n].score, 0);
  const max_points = known.length * 5;
  const missing_requirements = [];
  if (known.length < MIN_KNOWN) missing_requirements.push(`only ${known.length} of ${names.length} criteria have evidence (at least ${MIN_KNOWN} are needed)`);
  for (const g of REQUIRED_GROUPS) if (!g.any.some((n) => known.includes(n))) missing_requirements.push(`no evidence on ${g.label}`);
  const scorable = missing_requirements.length === 0;
  const score = scorable && max_points > 0 ? Math.round((100 * points) / max_points) : null;
  const line = scorable
    ? `${score} out of 100, based on ${known.length} of ${names.length} criteria`
    : `Not enough evidence to score: ${missing_requirements.join("; ")}.`;
  return { scoring_version: 2, score, scorable, known_count: known.length, total: names.length, points, max_points, known, not_known, missing_requirements, line, note: SCORE_NOTE };
}

const known = (criteria, n) => isKnown(criteria?.[n]) && Number.isInteger(criteria[n].score) ? criteria[n].score : null;

// The band the thresholds put the evaluation in, and whether PROCEED is allowed (the one rule enforced in code).
export function bandOf(criteria, view, anyFatal) {
  const T = THRESHOLDS;
  const wtp = known(criteria, "willingness_to_pay");
  const reachScores = ["customer_acquisition_feasibility", "distribution_channels"].map((n) => known(criteria, n)).filter((x) => x !== null);
  const reach = reachScores.length ? Math.max(...reachScores) : null;
  const proceed_blockers = [];
  if (anyFatal) proceed_blockers.push("a fatal risk is flagged");
  if (!view.scorable) proceed_blockers.push("there is not enough evidence to score");
  else if (view.score < T.proceed) proceed_blockers.push(`the score is ${view.score}, below ${T.proceed}`);
  if (wtp === null) proceed_blockers.push("willingness_to_pay is not known");
  else if (wtp < T.proceed_wtp) proceed_blockers.push(`willingness_to_pay is ${wtp}, below ${T.proceed_wtp}`);
  if (reach === null) proceed_blockers.push("neither customer_acquisition_feasibility nor distribution_channels is known");
  else if (reach < T.proceed_reach) proceed_blockers.push(`the better of customer_acquisition_feasibility and distribution_channels is ${reach}, below ${T.proceed_reach}`);
  const proceed_ok = proceed_blockers.length === 0;
  let band;
  if (anyFatal) band = "REJECT";
  else if (!view.scorable) band = "NOT ENOUGH EVIDENCE";
  else if (view.score < T.pivot) band = "REJECT";
  else if (proceed_ok) band = "PROCEED";
  else if (view.score < T.validate) band = "PIVOT";
  else band = "VALIDATE CHEAPLY";
  // A core criterion known to be very weak is a structural flaw: PIVOT at best.
  const core = ["customer_pain", "willingness_to_pay"].filter((n) => { const s = known(criteria, n); return s !== null && s <= 1; });
  if (core.length && (band === "PROCEED" || band === "VALIDATE CHEAPLY")) band = "PIVOT";
  return { band, proceed_ok, proceed_blockers, core_weak: core };
}

// Validate an evaluation and compute everything shown with it.
export function evaluate(ev, opts = {}) {
  const errors = [], warnings = [];
  const { errors: cErr } = checkCriteria(ev?.criteria, opts);
  errors.push(...cErr);
  const view = scoreView(ev?.criteria ?? {});
  const anyFatal = !!ev?.fatal_risks && Object.values(ev.fatal_risks).some((x) => x === true);
  const b = bandOf(ev?.criteria ?? {}, view, anyFatal);
  if (ev?.recommendation === "PROCEED" && !b.proceed_ok) errors.push(`PROCEED is not allowed: ${b.proceed_blockers.join("; ")}. PROCEED needs a score of ${THRESHOLDS.proceed} or more, willingness_to_pay of ${THRESHOLDS.proceed_wtp} or more and a reach criterion of ${THRESHOLDS.proceed_reach} or more, all from evidence`);
  else if (ev?.recommendation && b.band !== "NOT ENOUGH EVIDENCE" && ev.recommendation !== b.band) warnings.push(`the thresholds put this in ${b.band}, but the recommendation is ${ev.recommendation}: the rationale should say why`);
  return { errors, warnings, view, ...b };
}

// How a recorded evaluation reads, for either scale.
export function viewOfEvaluation(e) {
  const echo = e?.payload?.request_echo ?? {}, res = e?.payload?.result ?? {};
  if ((echo.scoring_version ?? res.scoring_version) === 2) {
    return { scoring_version: 2, score: echo.score ?? null, scorable: !!echo.scorable, known_count: echo.known_count, total: echo.total, line: echo.score_line, note: SCORE_NOTE, band: echo.band, not_known: echo.not_known ?? [], missing_requirements: echo.missing_requirements ?? [] };
  }
  const s = res.aggregate_score ?? echo.aggregate_score ?? null;
  return { scoring_version: 1, score: s, scorable: s !== null, known_count: null, total: CRITERIA_V1.length, line: s === null ? "Not scored" : `${s} out of 100 (old scale: all 13 criteria counted, unknowns scored 1 to 2)`, note: SCORE_NOTE, band: null, not_known: [], missing_requirements: [] };
}
