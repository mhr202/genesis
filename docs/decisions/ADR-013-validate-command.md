# ADR-013: `/genesis:validate`, research without building

**Status:** accepted, 2026-12-11

## Context
`/genesis:start` always runs in build mode. There, research, critique, scoring and the decision only shape the offer,
and the run goes straight on to building and selling. Founders also need to ask a smaller question first: is this
idea worth building at all? The server already had a `validate` operating mode, but no command used it.

The research and critic agents were told to read `docs/methods/research.md`, and the plugin did not ship that file. So
plugin installs ran research without its method.

## Decision
- **New skill `/genesis:validate <idea>`.** It runs research, critique, scoring and the decision in validate mode
  with a $0 spending cap, then writes `validation-report.md` and stops. It never calls a building, sending or charging
  tool.
- **Two depths.**
  - **Quick:** one research agent, about 10 to 15 findings.
  - **Deep:** three research agents in parallel on question groups, each question answered from two independent
    sources, then one pass to fill gaps.
- **A focus question** puts the founder's main doubt first in the brief.
- **Next steps:**
  - **Build it** resumes the same venture in build mode at strategy, keeping the recorded research and decision.
  - **Dig deeper** researches one question further, then re-runs the critique, the scoring and the decision.
  - **Compare** ranks the validation reports of several ventures.
- **The research method ships in the plugin** (`methods/research.md`). A read-only, ungated tool, `research_method`,
  serves it. Atlas pastes it into research and critic prompts, because plugin agents cannot read the plugin folder.
  The agent definitions keep their reference to `docs/methods/research.md`, which still works in the repository.
- **`venture_status` reports** `research_findings` and `validation_report`.

## Consequences
- Nothing in validate mode needs approval. The only outside traffic is web research and the server's source checks.
- Deep runs cost more tokens. The depth question says so.
- The method reaches the agents through Atlas's prompt rather than their own definitions. If Atlas leaves it out,
  research quality drops back to the agents' built-in rules. The skill makes passing the method a ground rule.
