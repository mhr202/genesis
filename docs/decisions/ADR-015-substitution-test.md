# ADR-015: The substitution test

**Status:** accepted, 2026-12-11

## Context
Many information products now compete with a general AI assistant the buyer already has. Validation checked who pays
and who else sells, but never whether a buyer could just ask an assistant to do the job. An idea can pass every other
check and still be replaced by a chat window.

## Decision
Validation gains a substitution test, run after research and before the critic, by a new role agent, `substitution`
(Twin).

1. **Blind attempt.** Atlas writes the core job in the buyer's words, with no product name, price, pitch or
   findings. Twin's first launch gets only that job. It makes one small attempt with ordinary tools: at most 8 searches
   or fetches, and under 800 words. It saves the attempt to `<venture>/substitution/attempt.md`.

   Twin has no Read, Glob, Grep or messaging tools, so it cannot look at the plan or the research, and a test checks
   this. It stays out of messaging for the same reason: a message could carry the pitch to it.
2. **Comparison.** A second, fresh launch gets the job, the attempt's text, and three to five outcomes a buyer cares
   about, with what the product promises for each. It judges each outcome as attempt, product or tie, and records one
   result with `record_substitution`:
   - **replaced:** the product wins at most a third of the outcomes;
   - **squeezed:** the attempt does part of the job;
   - **safe:** the product wins all, or all but one, and the attempt wins none;
   - **not_applicable:** not information work, with the reason.
3. **Protections.** Squeezed and safe must name what protects the product: private data, real actions,
   accountability, an existing workflow, or an audience. The server refuses "a better interface" as the reason.
4. **Dates.** The server stamps the test date and a recheck date 90 days later. `list_substitution` and
   `venture_status` say when the recheck is due.
5. **Consequences for the decision.** The critic and decision agents read the result. If it is **replaced**,
   `record_decision` refuses PROCEED unless `substitution_gap` names what the attempt failed to do that buyers need.
6. **Report.** The validation report gains a "Could AI replace this?" section: the result, the outcomes table, the
   protection, a link to the attempt, and both dates.

Discovery inherits all of this, because it validates its top ideas with the validate flow.

## Consequences
- Two short extra launches per validation. The limits keep the attempt cheap.
- The comparison judges an attempt against a promise. A vague promise does not beat a concrete attempt, and Twin is
  told to say so.
- The result goes stale as assistants improve, which is why every result carries a recheck date.
- The agent definitions were added and edited by the founder: `.claude/agents/` is write-protected.
