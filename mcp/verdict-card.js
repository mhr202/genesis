// The verdict card: one 1200x630 image that sums up a validation, drawn in code from recorded data (no model call).
// Pure functions: collectCardData() turns events into the card's numbers, renderVerdictCard() turns those into a
// self-contained SVG (system fonts only, no external references). actions.js writes it, and a PNG when rsvg-convert
// is installed. Nothing here touches the network.

import * as DL from "./data-lookups.js";
import * as SC from "./scoring.js";

export const REPO = "github.com/mhr202/genesis";
export const W = 1200, H = 630;

// Design tokens.
const T = {
  bg0: "#070B19", bg1: "#11183A", ink: "#F8FAFC", muted: "#94A3B8", faint: "#334155", track: "#1E2748",
  font: "'Inter','SF Pro Display','Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif",
};
export const VERDICTS = {
  "PROCEED": { color: "#22C55E", light: "#86EFAC", label: "PROCEED", icon: "check" },
  "VALIDATE CHEAPLY": { color: "#F59E0B", light: "#FCD34D", label: "VALIDATE CHEAPLY", icon: "flask" },
  "PIVOT": { color: "#A78BFA", light: "#DDD6FE", label: "PIVOT", icon: "turn" },
  "REJECT": { color: "#F43F5E", light: "#FDA4AF", label: "REJECT", icon: "cross" },
  null: { color: "#64748B", light: "#CBD5E1", label: "NO VERDICT YET", icon: "dots" },
};
const SUBSTITUTION_WORDS = { replaced: "Replaced", squeezed: "Squeezed", safe: "Safe", not_applicable: "Not applicable" };
const PROTECTION_WORDS = { private_data: "private data", real_actions: "real actions", accountability: "accountability", existing_workflow: "workflow", audience: "audience" };

export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
// Rough width of text in a bold sans: there are no font metrics without a font engine, so lines are fitted by an
// estimate that errs on the wide side (wide letters count more), and shortened with an ellipsis at a word boundary.
const charW = (ch) => (/[MW@%]/.test(ch) ? 0.86 : /[A-Z0-9$#&]/.test(ch) ? 0.66 : /[il.,'|:;!]/.test(ch) ? 0.3 : ch === " " ? 0.3 : 0.56);
export const textWidth = (s, size) => [...s].reduce((t, c) => t + charW(c), 0) * size;
export function fitLine(text, maxWidth, size) {
  const s = String(text).replace(/\s+/g, " ").trim();
  if (textWidth(s, size) <= maxWidth) return s;
  const words = s.split(" ");
  let out = "";
  for (const w of words) { const next = out ? `${out} ${w}` : w; if (textWidth(`${next}…`, size) > maxWidth) break; out = next; }
  if (!out) { out = ""; for (const c of s) { if (textWidth(`${out}${c}…`, size) > maxWidth) break; out += c; } }
  return `${out.replace(/[\s,;:.-]+$/, "")}…`;
}

const money = (s) => { const m = /\$\s?([\d,]+(?:\.\d+)?)\s*(k)?/i.exec(String(s ?? "")); if (!m) return null; return Number(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1); };
const period = (s) => (/\b(a|per|each|\/)\s?(month|mo)\b|monthly|\/mo\b/i.test(s) ? "month" : /\b(a|per|each|\/)\s?(year|yr)\b|annual|yearly|\/yr\b/i.test(s) ? "year" : "once");
const fmt$ = (n) => `$${Math.round(n).toLocaleString("en-US")}`;

// Goal math: how many customers (or sales a month) reach the founder's monthly income goal at this price.
export function goalMath(incomeGoal, price) {
  const g = money(incomeGoal), p = money(price);
  if (!g || !p || period(incomeGoal) !== "month") return null;
  const per = period(price);
  if (per === "month") return `${Math.ceil(g / p)} customers at ${fmt$(p)}/mo reach your ${fmt$(g)}/mo goal`;
  if (per === "year") return `${Math.ceil(g / (p / 12))} customers at ${fmt$(p)}/yr reach your ${fmt$(g)}/mo goal`;
  return `${Math.ceil(g / p)} sales a month at ${fmt$(p)} reach your ${fmt$(g)}/mo goal`;
}

const localYmd = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

// From the venture's events (and, for an idea found by /genesis:discover, its candidate and founder profile).
export function collectCardData({ events, today, candidate = null, profile = null, measured = null }) {
  const ok = (a) => events.filter((e) => e.kind === "action" && e.action === a && e.lifecycle === "succeeded");
  const start = events.find((e) => e.kind === "system" && e.payload?.message === "sprint started")?.payload ?? {};
  const decision = ok("record_decision").at(-1), evaluation = ok("record_evaluation").at(-1), sub = ok("record_substitution").at(-1);
  const findings = ok("record_research");
  const scoreView = evaluation ? SC.viewOfEvaluation(evaluation) : null;
  const sourced = findings.filter((e) => (e.evidence ?? []).some((x) => x.type === "source" || x.type === "measured")).length;
  const unsupported = findings.filter((e) => ["unsupported", "unknown"].includes(e.payload?.request_echo?.status)).length;
  const lines = [];
  if (sub) {
    const r = sub.payload?.result?.result, q = sub.payload?.request_echo ?? {};
    const prot = (q.protections ?? []).map((p) => PROTECTION_WORDS[p] ?? p);
    const tail = r === "replaced" ? "a general AI assistant does this job" : r === "not_applicable" ? "not information work" : prot.length ? `protected by ${prot.join(" + ")}` : "";
    lines.push({ kind: "substitution", tone: r === "replaced" ? "bad" : r === "safe" ? "good" : r === "squeezed" ? "warn" : "neutral", text: `Could AI replace it? ${SUBSTITUTION_WORDS[r] ?? r}${tail ? ` · ${tail}` : ""}` });
  }
  if (candidate?.screen?.fit) lines.push({ kind: "fit", tone: candidate.screen.fit.score >= 4 ? "good" : candidate.screen.fit.score >= 3 ? "warn" : "bad", text: `Founder fit ${candidate.screen.fit.score}/5${candidate.score !== undefined ? ` · screen ${candidate.score}/100 for your profile` : ""}` });
  const goal = profile?.income_goal && candidate?.price ? goalMath(profile.income_goal, candidate.price) : null;
  // Reachable buyers: a measured search volume when a lookup recorded one, otherwise said to be assumed.
  const reach = measured ? `${Math.round(measured.searches_per_month).toLocaleString("en-US")} searches/mo for "${measured.keyword}" (measured ${measured.date})` : "reachable buyers assumed, not measured";
  if (goal) lines.push({ kind: "goal", tone: "neutral", basis: measured ? "measured" : "assumed", text: `Goal math: ${goal} · ${reach}` });
  return {
    idea: String(start.idea ?? start.name ?? "Untitled idea").replace(/\s*\(from \S+ c\d+\)\s*$/, ""),
    verdict: decision ? (decision.payload?.result?.outcome ?? decision.payload?.request_echo?.outcome ?? null) : null,
    score: scoreView?.score ?? null,
    // How much the score rests on (ADR-020): "8 of 14 criteria", "not enough evidence", or the old scale.
    coverage: !scoreView ? null : scoreView.scoring_version !== 2 ? "old scale" : scoreView.scorable ? `based on ${scoreView.known_count} of ${scoreView.total} criteria` : `not enough evidence (${scoreView.known_count ?? 0} of ${scoreView.total})`,
    // The card carries the day the verdict was reached (local time), not the day it was drawn.
    findings: findings.length, sourced, unsupported, date: decision?.ts ? localYmd(decision.ts) : today, lines,
  };
}

const prettyDate = (ymd) => { const d = new Date(`${ymd}T12:00:00Z`); return Number.isNaN(d.getTime()) ? ymd : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }); };
const ICONS = {
  check: (c) => `<path d="M-11 1 L-3 9 L12 -8" fill="none" stroke="${c}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`,
  cross: (c) => `<path d="M-9 -9 L9 9 M9 -9 L-9 9" fill="none" stroke="${c}" stroke-width="5" stroke-linecap="round"/>`,
  turn: (c) => `<path d="M-10 8 L-10 -2 Q-10 -9 -3 -9 L9 -9 M3 -15 L9 -9 L3 -3" fill="none" stroke="${c}" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  flask: (c) => `<path d="M-5 -12 L5 -12 M-3 -12 L-3 -3 L-11 10 Q-12 13 -9 13 L9 13 Q12 13 11 10 L3 -3 L3 -12" fill="none" stroke="${c}" stroke-width="3.6" stroke-linejoin="round" stroke-linecap="round"/><path d="M-7 5 L7 5" stroke="${c}" stroke-width="3.6" stroke-linecap="round"/>`,
  dots: (c) => `<g fill="${c}"><circle cx="-9" cy="0" r="3.5"/><circle cx="0" cy="0" r="3.5"/><circle cx="9" cy="0" r="3.5"/></g>`,
};
const TONES = { good: "#22C55E", warn: "#F59E0B", bad: "#F43F5E", neutral: "#38BDF8" };

// The sprout mark from assets/icon.svg, redrawn small.
const sprout = (x, y, s) => `<g transform="translate(${x} ${y}) scale(${s})"><path d="M0 22 C0 9 -1 0 0 -12" fill="none" stroke="#5EE39A" stroke-width="4.5" stroke-linecap="round"/><path d="M-1 1 C-10 2 -20 -4 -23 -17 C-11 -18 -2 -11 -1 1 Z" fill="#5EE39A"/><path d="M1 -8 C6 -20 17 -27 28 -25 C26 -13 16 -6 1 -8 Z" fill="#B8F36B"/><circle cx="0" cy="24" r="6.5" fill="#FFB84D"/></g>`;

export function renderVerdictCard(d) {
  const v = VERDICTS[d.verdict] ?? VERDICTS.null;
  const X = 72, ideaMax = W - 2 * X;
  const ideaSize = textWidth(d.idea, 46) <= ideaMax ? 46 : 38;
  const idea = fitLine(d.idea, ideaMax, ideaSize);
  const score = Number.isFinite(d.score) ? Math.max(0, Math.min(100, Math.round(d.score))) : null;

  // Score ring.
  const cx = 972, cy = 352, r = 112, sw = 22, circ = 2 * Math.PI * r;
  const dash = score === null ? 0 : (circ * score) / 100;
  // Verdict stamp.
  const label = v.label, lw = Math.round(textWidth(label, 30) + 104);
  // Stats chips.
  const allSourced = d.findings > 0 && d.unsupported === 0;
  const chips = [
    { n: d.findings, label: d.findings === 1 ? "finding" : "findings", color: T.ink },
    { n: d.sourced, label: "with sources", color: "#5EE39A" },
    { n: d.unsupported, label: "unsupported", color: allSourced ? "#5EE39A" : d.unsupported ? "#FDA4AF" : T.ink, check: allSourced },
  ];
  const chipW = 228, chipH = 92, chipGap = 16, chipY = 288;
  const lines = (d.lines ?? []).slice(0, 3);

  const svg = [];
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`Genesis verdict: ${label}. ${d.idea}`)}">`);
  svg.push(`<title>${esc(`${label}: ${d.idea}`)}</title>`);
  svg.push(`<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${T.bg1}"/><stop offset="1" stop-color="${T.bg0}"/></linearGradient>
<radialGradient id="glow" cx="${cx / W}" cy="${cy / H}" r="0.55"><stop offset="0" stop-color="${v.color}" stop-opacity="0.42"/><stop offset="0.45" stop-color="${v.color}" stop-opacity="0.10"/><stop offset="1" stop-color="${v.color}" stop-opacity="0"/></radialGradient>
<radialGradient id="glow2" cx="0.02" cy="0.02" r="0.6"><stop offset="0" stop-color="#6366F1" stop-opacity="0.22"/><stop offset="1" stop-color="#6366F1" stop-opacity="0"/></radialGradient>
<linearGradient id="arc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${v.light}"/><stop offset="1" stop-color="${v.color}"/></linearGradient>
<linearGradient id="rule" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${v.color}" stop-opacity="0"/><stop offset="0.5" stop-color="${v.color}" stop-opacity="0.7"/><stop offset="1" stop-color="${v.color}" stop-opacity="0"/></linearGradient>
<pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.2" fill="#FFFFFF" fill-opacity="0.05"/></pattern>
</defs>`);
  svg.push(`<rect width="${W}" height="${H}" fill="url(#bg)"/><rect width="${W}" height="${H}" fill="url(#dots)"/><rect width="${W}" height="${H}" fill="url(#glow2)"/><rect width="${W}" height="${H}" fill="url(#glow)"/>`);
  svg.push(`<rect x="0" y="0" width="${W}" height="6" fill="${v.color}"/>`);
  svg.push(`<g font-family="${esc(T.font)}">`);
  // Header.
  svg.push(sprout(X + 12, 70, 0.78));
  svg.push(`<text x="${X + 44}" y="78" font-size="17" font-weight="700" letter-spacing="4" fill="${T.muted}">GENESIS · VALIDATION</text>`);
  // Idea.
  svg.push(`<text x="${X}" y="156" font-size="${ideaSize}" font-weight="800" fill="${T.ink}" letter-spacing="-0.5">${esc(idea)}</text>`);
  // Verdict stamp.
  svg.push(`<g transform="translate(${X} 190)"><rect width="${lw}" height="72" rx="36" fill="${v.color}" fill-opacity="0.16" stroke="${v.color}" stroke-width="2.5"/>`
    + `<circle cx="38" cy="36" r="22" fill="${v.color}"/><g transform="translate(38 36)">${ICONS[v.icon](T.bg0)}</g>`
    + `<text x="74" y="47" font-size="30" font-weight="900" letter-spacing="2.5" fill="${v.light}">${esc(label)}</text></g>`);
  // Stats chips.
  chips.forEach((c, i) => {
    const x = X + i * (chipW + chipGap);
    svg.push(`<g transform="translate(${x} ${chipY})"><rect width="${chipW}" height="${chipH}" rx="18" fill="#FFFFFF" fill-opacity="0.045" stroke="#FFFFFF" stroke-opacity="0.09"/>`
      + `<text x="22" y="52" font-size="40" font-weight="800" fill="${c.color}">${c.n}</text>`
      + `<text x="22" y="76" font-size="16" font-weight="600" fill="${T.muted}">${esc(c.label)}</text>`
      + (c.check ? `<g transform="translate(${chipW - 36} ${chipH / 2})" aria-label="every claim sourced"><circle r="17" fill="#22C55E"/><path d="M-7 0 L-2 5 L7 -5" fill="none" stroke="${T.bg0}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></g>` : "")
      + `</g>`);
  });
  // Optional lines.
  lines.forEach((l, i) => {
    const y = 432 + i * 40, color = TONES[l.tone] ?? TONES.neutral;
    svg.push(`<circle cx="${X + 8}" cy="${y - 7}" r="7" fill="${color}"/><text x="${X + 28}" y="${y}" font-size="20" font-weight="600" fill="#E2E8F0">${esc(fitLine(l.text, 740, 20))}</text>`);
  });
  // Score ring.
  svg.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${T.track}" stroke-width="${sw}"/>`);
  if (score !== null && score > 0) svg.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#arc)" stroke-width="${sw}" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>`);
  svg.push(`<text x="${cx}" y="${cy + 22}" text-anchor="middle" font-size="${score === null ? 72 : 80}" font-weight="900" fill="${T.ink}">${score === null ? "–" : score}</text>`);
  svg.push(`<text x="${cx}" y="${cy + 54}" text-anchor="middle" font-size="18" font-weight="700" fill="${T.muted}">${score === null ? (d.coverage?.startsWith("not enough") ? "NO SCORE" : "NOT SCORED") : "/ 100"}</text>`);
  // What the score rests on, and that it rates the evidence rather than predicting the outcome (ADR-020).
  const under = d.coverage ? d.coverage.toUpperCase() : "OPPORTUNITY SCORE";
  svg.push(`<text x="${cx}" y="${cy + r + 46}" text-anchor="middle" font-size="${textWidth(under, 15) + 2 * under.length > 300 ? 13 : 15}" font-weight="700" letter-spacing="2" fill="${T.muted}">${esc(under)}</text>`);
  if (d.coverage) svg.push(`<text x="${cx}" y="${cy + r + 70}" text-anchor="middle" font-size="14" font-weight="500" fill="${T.muted}">${esc(SC.SCORE_NOTE_SHORT)}</text>`);
  // Footer.
  svg.push(`<rect x="${X}" y="${H - 66}" width="${W - 2 * X}" height="1.5" fill="url(#rule)"/>`);
  svg.push(`<text x="${X}" y="${H - 30}" font-size="16" font-weight="600" fill="${T.muted}">${esc(prettyDate(d.date))}</text>`);
  svg.push(`<text x="${W - X}" y="${H - 30}" text-anchor="end" font-size="15" font-weight="600" fill="${T.muted}">Validated with Genesis · ${esc(REPO)}</text>`);
  svg.push(`</g></svg>`);
  return svg.join("\n") + "\n";
}

// Everything the card needs for one venture, straight from the store: its events and, for an idea from
// /genesis:discover ("(from <discovery id> c<n>)" in its idea), that candidate and the founder profile.
export function cardDataForVenture(store, sprintId, today) {
  const events = store.events({ sprintId, limit: 100_000 }).filter((e) => e.sprint_id === sprintId);
  const idea = events.find((e) => e.kind === "system" && e.payload?.message === "sprint started")?.payload?.idea ?? "";
  const link = /\(from (sprint-[A-Za-z0-9-]+) (c\d+)\)\s*$/.exec(idea);
  let candidate = null, profile = null;
  let measured = DL.bestSearchVolume(DL.lookupRows(events));
  if (link) {
    const rec = store.events({ sprintId: link[1], limit: 100_000 }).filter((e) => e.sprint_id === link[1] && e.kind === "action" && e.action === "record_candidates" && e.lifecycle === "succeeded").at(-1);
    candidate = (rec?.payload?.result?.candidates ?? []).find((c) => c.id === link[2]) ?? null;
    try { profile = JSON.parse(store.getMeta(`sprint_profile:${link[1]}`) ?? "null"); } catch { profile = null; }
    // An idea from discovery: a search volume measured during the signal hunt counts when the idea's own signals
    // cite that lookup.
    if (!measured && candidate) {
      const parent = store.events({ sprintId: link[1], limit: 100_000 }).filter((e) => e.sprint_id === link[1]);
      const cited = new Set(parent.filter((e) => e.kind === "action" && e.action === "record_research" && e.lifecycle === "succeeded" && (candidate.signals ?? []).includes(e.id))
        .flatMap((e) => (e.evidence ?? []).filter((x) => x.type === "measured").map((x) => x.ref)));
      measured = DL.bestSearchVolume(DL.lookupRows(parent).filter((r) => cited.has(r.lookup_id)));
    }
  }
  return collectCardData({ events, today, candidate, profile, measured });
}
