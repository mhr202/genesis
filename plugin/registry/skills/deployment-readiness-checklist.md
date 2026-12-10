---
name: deployment-readiness-checklist
description: Pass/fail items a site or service must satisfy before it is exposed publicly, scaled to the actual need.
genesis:
  kind: skill
  skill_id: deployment-readiness-checklist
  display_name: Deployment readiness checklist
  version: 1.0.0
  status: approved
  capabilities:
    - cloud-infrastructure
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Checklist
- Hosting matches the real load; the next size up is named and what triggers it.
- HTTPS by default; HTTP redirects.
- DNS ownership and records documented; no wildcard records.
- Backups: what, where, how often, last restore tested.
- Monitoring: an uptime check and where its alerts go.
- Secrets: none in the repository, none in the built site; where they live is documented.
- Deployment is repeatable from a clean checkout and documented in one place.
- Rollback: how to return to the previous version, and how long it takes.
- Cost: monthly estimate from the provider's pricing page, cited with retrieval date.
Report every item as pass, fail, or not applicable, with the evidence read.
