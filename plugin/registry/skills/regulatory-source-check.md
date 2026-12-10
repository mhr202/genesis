---
name: regulatory-source-check
description: How to turn 'is this allowed?' into dated, cited findings from primary legal and regulatory sources, without giving legal advice.
genesis:
  kind: skill
  skill_id: regulatory-source-check
  display_name: Regulatory source check
  version: 1.0.0
  status: approved
  capabilities:
    - regulatory-research
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Method
1. Fix the jurisdiction and the activity. No jurisdiction, no finding.
2. For each rule area, locate the **primary source** (statute, regulation, regulator guidance). Use secondary sources only to find it, and cite them as secondary.
3. Record the source's own date (enacted, amended, published) and your retrieval date; set `as_of` accordingly and run `grounding_check` on anything time-bound.
4. State the obligation in plain words and what it means for *this* business, then the status: supported, partial, unsupported, or contradicted.
5. Flag anything that would make the business unlawful as described as the first item of the output.
6. Close with the questions you could not answer from a primary source. This is not legal advice; say so in the output.
