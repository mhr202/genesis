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

## 3. Comparables: what happened to similar products?
One `research` agent, after the research. It finds **five to eight real products** that match the idea on all three
of: the same kind of buyer, the same sales channel, and a similar price range. A product that matches on fewer is not
a comparable: leave it out (`record_comparable` refuses it). Its prompt holds the `Today is` line, the method, the
idea, the brief, and these instructions, word for word:

> Search for failures on purpose, not only for products that are still selling. Easy searches return survivors.
> Run separate searches for products like this that shut down, were discontinued, were acquired and closed, or stopped
> updating: "<category> shut down", "<category> discontinued", "<product> alternative since it closed", archived app
> store listings, post-mortems, "we're shutting down" posts, and changelogs or repositories with no update in 18
> months. Record each product you keep with `record_comparable`: name, link, launch year, status (active, shut_down,
> acquired, abandoned, unknown) and a retrieved source for each fact, with `found_by: "failure_search"` for anything a
> failure search found. Record public numbers (stated revenue, review counts, install counts, team size) only when a
> source states them, with the source, its date and a quote containing the number. Never estimate a number; leave a
> missing one out. If your failure searches find nothing, record one finding whose `question` starts
> `Comparables (failures):`, status `unknown`, listing the searches you ran.

Then call `list_comparables`. It computes the **base rate** in code: how many comparables are still active, and how
many show evidence of paying customers. With fewer than four comparables there is no base rate, and it says so. If no
failed comparables were found, it says "No failed comparables found, which may mean they were not findable": never
treat that as good news. The server refuses the critique until this step is done, including the search for failures.

## 4. Substitution test: could a buyer just ask a general AI assistant?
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

## 5. Critique
One `critic` agent. Its prompt holds:
- the `Today is` line and the method;
- the idea and the brief;
- the comparables and the base rate (paste `list_comparables`' `base_rate` and its list), and an instruction to
  challenge them: are they really comparable, and were failures searched for?
- an instruction to read `list_research` and `list_substitution` and challenge both: is the attempt a fair test, and
  does the protection hold?

Never give it scores. In deep mode, it also checks that sources are independent.

## 6. Score
One `evaluator` agent, after the critique, scores the 14 criteria from `list_research`, citing findings, with the
comparables and the base rate in its prompt (from `list_comparables`). It does not see the critique.

Each criterion is either scored 0 to 5 from cited findings, or recorded as not known with what research would settle
it. Only a question that was never researched is not known: a search that found nothing (a `none_found` finding) is
known, and scores low where the absence is bad news. The server computes the score from the known criteria only and
returns it as a line, for example "61 out of 100, based on 8 of 14 criteria". It shows no score with fewer than 7
known criteria, or without evidence on demand, on payment (willingness to pay or proof of a paying market) and on
reach (acquisition or channels); the line then says which is missing. PROCEED is refused unless the score is 60 or
more, willingness to pay is 4 or more and the better reach criterion is 4 or more (ADR-020).

## 7. Decide
One `decision` agent records the decision (`record_decision`). It reads:
- the findings;
- the comparables and the base rate (from `list_comparables`, pasted into its prompt);
- the substitution test;
- the critique;
- the evaluation.

It must weigh the critique itself, because the evaluator did not see it. After **replaced**, PROCEED needs
`substitution_gap`. The rationale must state the base rate in the words `list_comparables` gives ("2 of 6 similar
products are still active"), or say there is no base rate and why; the server refuses it otherwise. If most
comparables failed, PROCEED must say in `different_this_time` what is specifically different this time, citing
findings in `different_refs`. In validation, the decision is the answer: never reshape the idea here.

## 8. Founder fit and goal math
For an idea from discovery, `validation_pipeline` returns the founder fit and the goal math, computed from the profile
and the idea's price. They go into the report and onto the card. Nothing to do for an idea without a profile.
The goal math says where the number of reachable buyers came from: a measured monthly search volume when a data
lookup recorded one (in this venture, or in the discovery signal hunt that produced the idea), otherwise "assumed,
not measured". Use the same wording in the report.

## 9. Report
Write `<venture>/validation-report.md`, plain and short, from the record:
1. **Verdict** and why, in one or two sentences.
2. **Scorecard:** the score line exactly as `list_evaluations` gives it (`score_line`), and directly under it the
   `score_note`: "This score rates the idea on the evidence found. It does not predict the outcome, which also depends
   on the founder's reach and execution." Then the 14 criteria as a table: score out of 5 with a one-line reason and
   the finding ids, or "not known" with what would settle it. With no score, list what is missing instead of a
   number.
3. **Strongest evidence for and against:** three to five each, with source links and finding ids.
4. **Could AI replace this?**
   - the result and the job as tested;
   - the outcomes table;
   - the protection, or the reason it does not apply;
   - a link to [the attempt](substitution/attempt.md);
   - the test and recheck dates;
   - the `substitution_gap` if PROCEED followed replaced.
5. **Founder fit and goal math**, when step 8 returned them.
6. **What the critic challenged**, and how the decision answered.
7. **What happened to similar products:** paste the `section` from `list_comparables` as it is: the base rate in one
   sentence (or why there is none), then the table of name, status, launch year, known numbers and sources.
8. **Contradictions.**
9. **Measured data:** paste the `section` from `list_data_lookups` as it is. It lists each lookup with its number,
   date and cost, a line for each lookup that failed, and the paid total. Leave this section out only when no data
   source is on.
10. **Still unknown**, each with the cheapest test the agents could run.
11. **If you build it**, labelled as suggestions.
12. **Sources**, with dates.

## 10. Card
Call `render_verdict_card`. It writes `<venture>/verdict-card.svg`, plus a PNG when `rsvg-convert` is installed. In the
chat, give the verdict and a five-line summary in plain sentences, without ids. End with the card's path, and if there
is no PNG, one line from `png_options`.
