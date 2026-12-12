---
name: evidence-grounded-research
description: "The core research method: every claim is a question, a sourced answer, a status, a confidence, and an as-of date. Reference method for any role that produces findings."
genesis:
  kind: skill
  skill_id: evidence-grounded-research
  display_name: Evidence-grounded research
  version: 1.0.0
  status: approved
  capabilities:
    - market-research
    - regulatory-research
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Method
This skill points at the authoritative method document: **`docs/methods/research.md`** (in a plugin install, the copy Atlas pastes into the prompt). Read it before producing any finding.

Summary of the non-negotiables:
1. Ground every date with `ping`'s `today`; model memory is not a calendar.
2. One finding per question. Each finding has `claim`, `status` (supported / partial / unsupported / contradicted), `confidence`, `temporal`, `as_of`, `sources` (with tier and retrieval date), and the `searches` run.
3. Primary sources outrank secondary ones; say which tier each source is.
4. Record what was *not* found. An absent finding is a finding.
