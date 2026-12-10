---
name: wcag-quick-audit
description: A static checklist for the accessibility failures a first-time visitor hits most, each tied to the WCAG success criterion it breaks.
genesis:
  kind: skill
  skill_id: wcag-quick-audit
  display_name: WCAG 2.2 AA quick audit
  version: 1.0.0
  status: approved
  capabilities:
    - accessibility-review
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Checklist (static review)
- Text alternatives for images and icons (1.1.1).
- Headings form an outline; one `h1` (1.3.1, 2.4.6).
- Every form control has a visible, programmatic label (1.3.1, 3.3.2, 4.1.2).
- Link text makes sense out of context (2.4.4).
- Colour is not the only carrier of meaning; contrast of body text at least 4.5:1 where computable from the stylesheet (1.4.1, 1.4.3).
- All interaction reachable and operable by keyboard; no traps (2.1.1, 2.1.2); visible focus (2.4.7).
- Page language declared (3.1.1); page has a title (2.4.2).
- Motion and auto-playing content can be paused (2.2.2).
- Target size at least 24×24 CSS px where computable (2.5.8).
Report each failure as: element quoted, criterion, why it fails, fix.
