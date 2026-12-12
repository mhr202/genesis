# Validation pipeline

The one sequence of checks that every idea goes through, whether it comes from `/genesis:validate`, from
`/genesis:discover` (each finalist), or from `/genesis:start` (up to the decision). Atlas follows it step by step:
`validation_pipeline` returns this text, and which steps this venture has done, and the next one. Add a check here and
every flow runs it.

**Inputs Atlas brings:** the idea, `today` (from `ping`), the depth (quick or deep), the founder's focus, and, for an
idea from discovery, its signals and the founder profile.

**Presentation, everywhere:**
- Every total is out of 100.
- Finding and event ids belong in the files (`research.md`, `validation-report.md`), never in chat messages.
- The chat uses plain sentences.

## 1. Brief
Turn the idea into the brief, following section 1 of the research method: the 5 to 10 things that must be true for it
to work, each written as a question research can answer. Put the founder's focus first. Write `<venture>/plan.md` with
the idea, `today`, the depth, the focus and the brief.

## 2. Research
Every research prompt holds:
- the `Today is` line;
- the research method, word for word;
- the idea and the full brief;
- the focus;
- the venture folder;
- what to send back (the method's decision summary).
- which data sources are on, and the paid allowance left (from `list_data_providers`), so the agent uses them as the
  method's "Measured data" section says.

For an idea from discovery, add its signals as leads to re-check and record in this venture.
- **Quick:** one `research` agent with the whole brief: 10 to 15 findings, and stop once every question has at least
  one.
- **Deep:** three `research` agents **in parallel**, each owning a group of questions:
  1. the customer problem, demand and market size;
  2. competitors, their prices, and what buyers already pay for;
  3. reaching buyers, rules and regulation, and timing.

  Each question is answered from at least two independent sources, with 8 to 15 findings each. Then one gap pass,
  only for questions left without coverage.

Write `<venture>/research.md` from `list_research`: findings grouped by brief question, each with its event id, status,
confidence and source link.

## 3. Substitution test: could a buyer just ask a general AI assistant?
The server requires this before the critique.
1. **Core job.** One or two sentences in the buyer's words: no product name, price, pitch or findings.
2. **Attempt.** The first launch of the `substitution` agent gets only the `Today is` line, the core job, the venture
   folder and the limits:
   - one attempt, at most 8 searches or fetches, under 800 words;
   - saved to `<venture>/substitution/attempt.md`;
   - nothing recorded.

   If the job works on the buyer's own material, it uses a realistic public sample and names it. If the job is not
   information work, it says so in one line.
3. **Comparison.** A fresh launch gets the job, the attempt's full text, and three to five buyer outcomes, each with
   what the product promises (from `plan.md`). It judges each outcome as attempt, product or tie, and records one
   result with `record_substitution`: replaced, squeezed, safe or not_applicable. Squeezed and safe must name a
   protection (private data, real actions, accountability, an existing workflow, or an audience); a better interface
   does not count.

## 4. Critique
One `critic` agent. Its prompt holds:
- the `Today is` line and the method;
- the idea and the brief;
- an instruction to read `list_research` and `list_substitution` and challenge both: is the attempt a fair test, and
  does the protection hold?

Never give it scores. In deep mode, it also checks that sources are independent.

## 5. Score
One `evaluator` agent, after the critique, scores the 13 criteria from `list_research`, citing findings. It does not
see the critique.

## 6. Decide
One `decision` agent records the decision (`record_decision`). It reads:
- the findings;
- the substitution test;
- the critique;
- the evaluation.

It must weigh the critique itself, because the evaluator did not see it. After **replaced**, PROCEED needs
`substitution_gap`. In validation, the decision is the answer: never reshape the idea here.

## 7. Founder fit and goal math
For an idea from discovery, `validation_pipeline` returns the founder fit and the goal math, computed from the profile
and the idea's price. They go into the report and onto the card. Nothing to do for an idea without a profile.
The goal math says where the number of reachable buyers came from: a measured monthly search volume when a data
lookup recorded one (in this venture, or in the discovery signal hunt that produced the idea), otherwise "assumed,
not measured". Use the same wording in the report.

## 8. Report
Write `<venture>/validation-report.md`, plain and short, from the record:
1. **Verdict** and why, in one or two sentences.
2. **Scorecard:** the 13 criteria, each out of 100 (its 0 to 5 score times 20), with a one-line reason and the finding
   ids; the total out of 100.
3. **Strongest evidence for and against:** three to five each, with source links and finding ids.
4. **Could AI replace this?**
   - the result and the job as tested;
   - the outcomes table;
   - the protection, or the reason it does not apply;
   - a link to [the attempt](substitution/attempt.md);
   - the test and recheck dates;
   - the `substitution_gap` if PROCEED followed replaced.
5. **Founder fit and goal math**, when step 7 returned them.
6. **What the critic challenged**, and how the decision answered.
7. **Contradictions.**
8. **Measured data:** paste the `section` from `list_data_lookups` as it is. It lists each lookup with its number,
   date and cost, a line for each lookup that failed, and the paid total. Leave this section out only when no data
   source is on.
9. **Still unknown**, each with the cheapest test the agents could run.
10. **If you build it**, labelled as suggestions.
11. **Sources**, with dates.

## 9. Card
Call `render_verdict_card`. It writes `<venture>/verdict-card.svg`, plus a PNG when `rsvg-convert` is installed. In the
chat, give the verdict and a five-line summary in plain sentences, without ids. End with the card's path, and if there
is no PNG, one line from `png_options`.
