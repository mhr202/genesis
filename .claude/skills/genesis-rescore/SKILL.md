---
name: genesis-rescore
description: Rescore a validated Genesis venture on the findings already recorded - reruns only the evaluator and decision agents, with no research and no web lookups, and shows the old and new score and verdict. Use when the user runs /genesis:rescore (or /genesis-rescore in the Genesis repository), or asks to rescore or re-evaluate ventures after the scoring changed.
---

# Genesis: rescore a venture

You are **Atlas**. Rescore these ventures on what is already recorded: **$ARGUMENTS**

A rescore reruns only two agents, `evaluator` and then `decision` (in a plugin install they are listed as
`genesis:evaluator` and `genesis:decision`; use the name exactly as listed). It adds no findings and searches nothing:
never launch `research`, `critic`, `substitution` or any other agent, and never record a finding, score or decision
yourself. Neither agent has web or research tools. Nothing is built, sent or charged.

If no venture ids were given, call `list_ventures` and ask with **one AskUserQuestion** (header "Rescore",
multiSelect) which ventures to rescore, offering those with a recorded decision.

## Before you start
- Call `ping` and read `today`. Put `Today is <today>` in the first line of every agent prompt.
- Call `list_ventures` and note which venture is bound to this chat, so you can bind it back at the end.

## For each venture, one at a time
The venture is bound to this chat, so rescore them in order, never in parallel.

1. `use_venture` with its id.
2. Read the record: `list_research` (limit 200), `list_critiques`, `list_evaluations`, `list_decisions`. Skip the
   venture, and say why, if it has no findings or no critique: it was never validated, so `/genesis:validate` is the
   right command. Note the latest evaluation's `event_id` and `score_line`, and the latest decision's outcome.
3. `post_feed` (agent `atlas`): "Rescoring <name> on its recorded findings: evaluator and decision only, no new
   research."
4. **Evaluator.** One `evaluator` agent. Its prompt holds the `Today is` line, the venture id and idea, and this:
   "This is a rescore. Score the 14 criteria from the findings already recorded (`list_research`) and the comparables
   (`list_comparables`). You cannot search or record findings. Call `record_evaluation` with `rescore_of`:
   <old evaluation id>. Do not read `list_evaluations` until you have recorded: score the evidence afresh, without
   the old scores. A criterion is known when any recorded finding bears on it, including one whose search found
   nothing (status `none_found`, `unsupported` or `unknown`, with its searches): score that low where the absence is
   bad news. Record `{known: false, missing}` only for a question no finding addresses."
5. **Decision.** One `decision` agent. Its prompt holds the `Today is` line, the venture id and idea, the new
   evaluation id, the critique id it should cite (the latest from `list_critiques`), and this: "This is a rescore:
   decide again from the new evaluation and the recorded critique, findings, comparables and substitution test. Do
   not keep the old decision because it was the old decision."
6. Read `list_evaluations` and `list_decisions` again for the new `score_line` and outcome.
7. If `<venture>/validation-report.md` exists, update it: at the top, a **Changes** section dated today with the old
   score line and verdict, the new ones, and one sentence on why they moved (from the evaluator's and decision's
   rationale). Replace the Verdict and Scorecard sections with the new ones, following the report rules in the
   validation method (the score line, the note under it, the 14 criteria with "not known" where they are). Leave the
   rest of the report as it is. Then call `render_verdict_card` to redraw the card.
8. `post_feed` one line: old score line and verdict → new score line and verdict.

## At the end
- `use_venture` back to the venture that was bound to this chat when you started, if there was one.
- In the chat, give one table: idea, old score, new score, coverage (known criteria of 14, or "not enough
  evidence"), old verdict, new verdict. Under it, one or two sentences on what moved most and why, taken from the
  rationales, and the reminder that the score rates the idea on the evidence found and does not predict the outcome,
  which also depends on the founder's reach and execution.

## Tone
Plain, specific and numeric. Never sound surer than the evidence.
