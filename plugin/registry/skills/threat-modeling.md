---
name: threat-modeling
description: A repeatable way to enumerate trust boundaries, entry points, and secrets in a component and rate each finding by a concrete failure scenario.
genesis:
  kind: skill
  skill_id: threat-modeling
  display_name: Lightweight threat modelling
  version: 1.0.0
  status: approved
  capabilities:
    - security-threat-modeling
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Method
1. **Inventory**: list every file read, every entry point (HTTP route, tool, hook, CLI), every trust boundary crossed, and every secret or credential handled.
2. **Per entry point**, ask: who can reach it; what input do they control; what happens if the input is hostile, missing, replayed, or oversized; what does success let the caller do next.
3. **Per secret**: where it lives, who can read it, whether it can appear in a log, a store row, or a tool result.
4. **Rate** each finding by its worst realistic failure scenario, written as "a caller who … can …". Critical = unauthorised write or spend; high = unauthorised read of sensitive data or boundary bypass; medium = integrity or availability loss with a workaround; low = hardening.
5. **Declare coverage**: what was not examined and why.
Never report a category ("injection risk") without the concrete path that produces it.
