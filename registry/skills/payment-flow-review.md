---
name: payment-flow-review
description: How to map a customer's path from intent to paid-and-provisioned, the events between, and what each failure does, against the provider's current documentation.
genesis:
  kind: skill
  skill_id: payment-flow-review
  display_name: Payment flow review
  version: 1.0.0
  status: approved
  capabilities:
    - payments-integration
  provenance:
    source: core
    approved_by: founder mandate, Phase 4.1
    approved_on: 2026-11-03
---

# Method
1. Name the offer, price, interval, currency, and who the customer is (from `company/pricing.md` and the latest decision).
2. Draw the path: intent → checkout → payment attempt → confirmation event → access granted → receipt → renewal → cancellation / refund.
3. For every arrow, fetch the provider page that documents it **today**; cite URL and retrieval date. No fees, limits, or behaviours from memory.
4. For every step, write the failure branch: declined card, abandoned checkout, duplicate webhook, webhook never arrives, refund after access, chargeback.
5. Mark PCI scope: what card data, if any, touches company systems. The target is none.
6. End with a test plan in the provider's test mode and the risks ranked by money at stake.
