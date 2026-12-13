// Criteria objects for record_evaluation in tests (ADR-020 scale).
import { CRITERIA, WTP_BASIS } from "../../mcp/scoring.js";

// Nothing researched: every criterion not known. Shows no score; PROCEED is refused, every other outcome allowed.
export const unknownCriteria = () => Object.fromEntries(CRITERIA.map((c) => [c, { known: false, missing: "not researched in this test fixture" }]));

const basisFor = (score) => (score >= 5 ? "direct" : score === 4 ? "same_offer" : "substitute");

// Every criterion known and resting on refs, scored `fill` unless overridden; null in overrides leaves it not known.
// A finding counts once for payment (ADR-020): with two or more refs, willingness_to_pay rests on the first and
// paying_market_proof on the rest; with one ref, paying_market_proof is left not known.
export function scoredCriteria(refs, overrides = {}, fill = 3) {
  const refsFor = (c) => c === "willingness_to_pay" ? refs.slice(0, 1) : c === "paying_market_proof" ? refs.slice(1) : refs;
  return Object.fromEntries(CRITERIA.map((c) => {
    const score = c in overrides ? overrides[c] : fill;
    if (score === null || refsFor(c).length === 0) return [c, { known: false, missing: "not researched in this test fixture" }];
    return [c, { score, evidence_refs: refsFor(c), ...(c === "willingness_to_pay" ? { basis: basisFor(score) } : {}) }];
  }));
}

// Clears the PROCEED floor: 80 out of 100, payment 4, reach 4.
export const proceedCriteria = (refs) => scoredCriteria(refs, {}, 4);

export { WTP_BASIS };
