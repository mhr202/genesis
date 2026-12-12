# ADR-017: One validation pipeline, and eight fixes to discovery

**Status:** accepted, 2026-12-12

## Context
A real discovery run showed eight problems:
1. Profile answers could be skipped.
2. Constraints that rarely work together went unflagged.
3. Ideas that broke the profile reached research, or vanished without a reason.
4. Ideas a platform already gave away free were researched in full.
5. The finalists clustered on one kind of signal.
6. Validate, discover and start each kept their own copy of the validation steps.
7. A run where nothing fitted still recommended something.
8. Scores used several scales, and chat messages were full of ids.

## Decision
1. **Required answers.** `record_profile` requires country, skills, an income target and a won't-do list (`["nothing"]`
   is an answer). In a discovery venture (`begin_sprint purpose: "discovery"`), `record_research` and
   `record_candidates` are refused until the profile is complete. The skill asks again on silence.
2. **Conflict check in code.** `profileConflicts()` (`mcp/discovery.js`) flags combinations that rarely work, for
   example income within 30 days, part time, with no audience. It names the constraint that would help most to relax
   (`relaxFirst`). Research stays blocked until the founder relaxes it, or chooses to continue
   (`conflicts_acknowledged`).
3. **Hard filters before research.** Budget, hours, model, customer, business type, the won't-do list (each idea
   declares what it `involves`) and skills (each idea declares `skills_required`). A filtered idea stays in the list
   with its reason and is never researched.
4. **Incumbent check.** Every idea that passes the filters needs one recorded `Incumbent (cN)` finding: does the
   platform owner or an incumbent offer it free, built in, paid or not at all? Free or built in means it goes no
   further.
5. **Finalists picked by the server:**
   - up to three, by weighted score out of 100;
   - at most one per signal type (spending, forced demand, buyer voice), lifted only when every eligible idea comes
     from one type;
   - `source_balance` says when the cap changed the result.
6. **One pipeline.** `docs/methods/validation-pipeline.md` (shipped as `methods/`) is served by `validation_pipeline`,
   with each step's status for the venture:
   1. brief
   2. research
   3. substitution test
   4. critique
   5. score
   6. decide
   7. founder fit and goal math
   8. report
   9. card

   `/genesis:validate`, each discovery finalist and `/genesis:start` (up to the decision) all follow it, and their own
   copies are gone. In validate mode the server refuses a critique before the substitution test.
7. **Honest ending.** The `summary` from `record_candidates` and `list_candidates` (which also counts the verdicts of
   validated finalists) says "Nothing fits" first when nothing does. It then names the constraint that blocked the most
   ideas, gives the closest idea clearly labelled as not fitting with what would let it fit, and suggests a narrower
   rerun. Only finalists validated PROCEED or VALIDATE CHEAPLY can be recommended.
8. **Presentation.** Screen scores and totals are out of 100. Rankings no longer return raw sums. Ids stay in files.
   The skills and the pipeline forbid ids in chat, and the server's summaries are plain sentences.

## Consequences
- The founder answers one more card. Discovery can now end with "Nothing fits", by design.
- Finalists drop from five to three, and their evidence is more varied.
- A check added to the pipeline reaches every flow without further edits.
