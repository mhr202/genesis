# ADR-020: Scoring on evidence, with coverage, and a judgment test set

**Status:** accepted, 2026-12-12

## Context
Nine validated ideas scored between 38 and 54 out of 100, including three backtests of products known to have
succeeded. The evaluator's instructions said to score a criterion with no supporting finding at 1 or 2, and the total
was always out of all 13 criteria (65 points). Every unknown pulled the idea toward the same middle, so the score said
more about how much was missing than about the idea. Two more problems sat in the criteria: one competition criterion
was lowered by many small paid competitors, which are proof that a market pays; and willingness to pay had no rule
for how strong the evidence had to be.

## Decision
1. **Unknown is separate from bad.** Each criterion is either scored 0 to 5 from cited findings, or recorded as
   `{known: false, missing}` with what research would settle it. Only a question that was never researched is
   unknown. A criterion must cite at least one finding, comparable or data lookup of the venture to be scored.
2. **A search that found nothing is known.** New finding status `none_found`, with the queries in `searches` and the
   places searched in `searched_where`. Existing `unsupported` and `unknown` findings, which already require their
   searches, count the same way. Where absence is bad news (customer pain, demand, willingness to pay, paying market,
   acquisition, channels), a criterion resting only on such findings scores 0 or 1. Elsewhere an empty search can be
   good news (no regulation found, no entrenched incumbent found) and is left to the evaluator.
3. **The score is computed in code** (`mcp/scoring.js`) as the percentage of the points available on the known
   criteria, and shown with its coverage: "61 out of 100, based on 8 of 14 criteria". No score is shown, and the line
   says which requirement is missing, with fewer than 7 known criteria, or without evidence on each of: demand
   (demand_evidence), payment (willingness_to_pay or paying_market_proof) and reach (customer_acquisition_feasibility
   or distribution_channels).
4. **Competition splits in two,** giving 14 criteria: `entrenched_incumbents` (scored as quality: 5 is none
   entrenched, 0 a dominant incumbent with lock-in) and `paying_market_proof` (5 is many existing players with
   evidence of paying customers). Many small paid competitors raise the second and leave the first alone.
5. **Willingness to pay has a basis** that caps it: `direct` (5: a pre-sale, deposit or signed commitment for this
   offer), `same_offer` (4: the same offer bought by the same kind of buyer at a comparable price, from someone
   else), `substitute` (3: comparable buyers paying comparable prices for close substitutes), `searched_none` (1). It
   stays distinct from `paying_market_proof`, which asks only whether the market has paying customers at all.
   **A finding counts once for payment:** the server refuses a finding cited under both. Added after the first
   rescore, where one list of competitors earned 9 points across the two and put a discovery idea above all three
   backtests.
   Substitutes are capped at 3 as asked. The 4 is for the same offer, not a substitute, so that PROCEED (which needs
   4) is reachable from research without a pre-sale, but not from substitutes alone.
6. **Thresholds.** PROCEED: score 60+, willingness_to_pay known at 4+, the better of acquisition and channels known
   at 4+, no fatal risk. VALIDATE CHEAPLY: 45 to 59, or 60+ without the payment and reach conditions. PIVOT: 30 to 44,
   or customer_pain or willingness_to_pay known at 1 or less. REJECT: a fatal risk, or below 30. Not enough evidence:
   no score, and PROCEED refused. **Only the PROCEED floor is enforced in code,** on both `record_evaluation` and
   `record_decision` (which also refuses PROCEED on an old-scale evaluation), and it only ever refuses PROCEED. The
   other bands are computed and stored as `band`; a recommendation or decision that differs only gets a warning.
   The thresholds were set before any venture was rescored and are not tuned to the results.
7. **The note under every score:** "This score rates the idea on the evidence found. It does not predict the outcome,
   which also depends on the founder's reach and execution." It comes from code (`score_note`), goes under the score
   in the report, and in short form on the verdict card.
8. **`/genesis:rescore`** reruns only the evaluator and decision agents on a venture's recorded findings. Neither
   agent has web or research tools, so no research happens by construction. The new evaluation names the one it
   replaces (`rescore_of`), keeps its old score line, and the report gets a Changes section.
9. **A judgment test set** (`test/judgment/`): three backtests and six discovery ideas. Rescored, every backtest must
   score above every discovery idea. `npm test` checks that ordering on the recorded results, recomputing each score
   in code, and only warns when the evaluator or decision prompt has changed since they were recorded; it never needs
   the local store, so it cannot fail for a contributor who does not have it. `npm run judgment:check`, run before a
   release, fails on a stale prompt hash, missing ventures or a broken ordering. `npm run judgment:record` writes new
   results from the store after a rescore, and refuses when the ordering fails.

## Alternatives considered
- **Keep scoring unknowns low, and show coverage beside the number.** Still compresses every idea toward the middle;
  the number would keep measuring missing evidence.
- **Treat an empty search as unknown.** It would raise ideas whose payment evidence was searched for and not found.
  Recording the search as a finding keeps that bad news in the score.
- **Enforce every band in code.** Bands are a guide; the decision agent weighs the critique, which the evaluator
  never sees. Only PROCEED, the outcome that unlocks building, gets a hard floor.
- **Run the judgment set in npm test.** It needs model runs and the maintainer's local findings, so it cannot run in
  CI or for contributors.

## Consequences
- Old evaluations stay as they were and read as "old scale" in reports, the card, Compare and `/genesis:status`.
  A PROCEED needs a current-scale evaluation, so an old venture must be rescored before it can proceed.
- **The judgment set is local for now.** Its findings exist only in the maintainer's store, so only the maintainer can
  regenerate the results after a prompt change. A scrubbed public fixture of the nine ventures' findings (with founder
  details such as location and budget removed) is planned, so that anyone can rerun the set.
- More criteria may be marked not known, so more ideas show "not enough evidence". That is the intended outcome: the
  report then lists what to research.

## Judgment set status at release (0.9.0): pending
Five of the nine ventures were rescored twice on their recorded findings, with no new research.

| Idea | Kind | Old scale | First rescore | Second rescore (with the one-finding-per-payment rule) |
|---|---|---|---|---|
| Shopify B2B price lists | discovery | 49 | 58 | 53 |
| Privacy-first analytics (as of 2019) | backtest | 52 | 51 | 51 |
| Multi-show podcast hosting (as of 2018) | backtest | 54 | 53 | 51 |
| Testimonial wall (as of 2021) | backtest | 49 | 57 | 50 |
| n8n Cloud agent traces | discovery | 48 | 50 | 47 |

The ordering is not met: one discovery idea scores 2 to 3 points above all three backtests, and the thresholds were
not changed to fix that. Two things explain it.
- The same findings scored about 5 points apart on different runs (57, then 50), which is as large as the gaps the
  test asks about. A rule that every backtest must beat every discovery idea, on single runs inside a 6-point band,
  passes or fails by chance.
- Researched only with sources from before their dates, none of the backtests found anyone paying for the specific
  product. The scorer rates that evidence as thin, which it is; these products succeeded largely on execution, which
  the score does not measure.

So `test/judgment/results.json` is not recorded, `npm test` skips the ordering check, and `npm run judgment:check`
fails until the set is settled. Open options: compare medians of repeated runs, or strengthen the backtests'
research on the gaps their critics named (for example competitor pricing before each date) and rescore.
