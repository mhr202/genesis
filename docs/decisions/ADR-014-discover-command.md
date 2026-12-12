# ADR-014: `/genesis:discover`, ideas from evidence

**Status:** accepted, 2026-12-11

## Context
Some founders arrive with no idea. Asked for "a business idea" with nothing to go on, a model gives everyone the same
few ideas: an AI newsletter, an app, a course, a template. They are crowded, they fit nobody in particular, and nothing
shows anyone pays for them. Validating many ideas properly is also expensive, so most have to be cut cheaply first.

## Decision
`/genesis:discover` is a funnel that starts from evidence, not imagination:

1. **Profile:** three question cards and one line of free text.
   - **Questions:** commitment (side hustle, part-time or full time), model (a business, an open-source project, or
     either), money to invest, goal (income soon, side income, replace a salary, or something big), field, reach,
     customer type, risk, and how far to go.
   - **Free text:** country, skills, an income target, and anything the founder won't do.

   `record_profile` stores it. This is what makes the ideas theirs, and the server holds every idea to it:
   - **Hard limits.** `record_candidates` refuses an idea that costs more to start than the budget, needs more hours
     than the commitment allows, has the wrong model or customer type, or is open source with no way to pay its
     maintainers. Every idea must state its startup cost, hours, model, customer and how it makes money.
   - **Weights.** The screen's seven criteria (pays, fit, deliverable, reachable, speed, size, moat) are weighted by
     the profile, and the server computes a score out of 100. A side hustle weights speed and low upkeep. "Something
     big" weights size and moat. Low risk weights proven spending. The same ideas rank differently for different
     founders.
   - **Open source** gets its own signals: requests for open-source alternatives, abandoned popular projects, licence
     changes, sponsorship and paid support. Its "pays" means users fund it.
2. **Signal hunt:** three research agents in parallel, each hunting one kind of signal in the founder's fields:
   - **spending:** repeated freelance work, disliked or repriced tools, published service prices;
   - **forced demand:** rules, deadlines and platform changes;
   - **voice of the buyer:** public requests and complaints.

   Signals are ordinary research findings with sources.
3. **Ideas:** the strategy agent writes 10 to 15 candidates, each citing the signals it answers.
   `record_candidates` (Atlas only) **refuses any idea that cites no supported or contradicted finding of the venture**,
   refuses repeats, and flags generic ideas against a fixed list (`mcp/discovery.js`).
4. **Screen**, with no new research beyond a crowdedness check:
   - The critic challenges the ideas without seeing scores.
   - The evaluator scores the seven criteria without seeing the critique.
   - Atlas records the screened list.
   - The server computes the weighted scores and keeps at most five. It refuses to keep an idea with fewer than two
     distinct signals or none that holds today, and refuses to keep a generic idea without a reason.
5. **Validate the top 3** one after another, with the `/genesis:validate` flow at quick depth. One chat holds one
   venture at a time, and findings are tagged with the chat's venture. Each validated idea's venture records
   `(from <discovery id> c<n>)` to link back.
6. **Compare and choose.** A REJECT is never recommended. The chosen idea goes to build mode with its research kept.

"Shortlist only" stops after step 4, at about a third of the cost.

## How we know it works
`scripts/discover-benchmark.js` grades runs from the log; `docs/methods/discovery-benchmark.md` gives the test. It
uses three made-up profiles and a baseline of ideas generated without evidence, validated the same way. The funnel has
to beat the baseline's share of PROCEED and VALIDATE CHEAPLY verdicts, or its extra steps aren't paying for themselves.

## Consequences
- A full run costs roughly five quick validations, and the profile step says so.
- The screen's scores are relayed by Atlas: the evaluator returns them, and Atlas records them with
  `record_candidates`. They are a filter, not an evaluation. The validations that follow are recorded and attributed
  as usual.
- The generic-idea list is a blunt instrument. It flags rather than forbids, and a kept flagged idea needs a reason.
