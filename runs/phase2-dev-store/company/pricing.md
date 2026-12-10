# Pricing — Monday Tax Memo

**Owner:** Ledger (finance) · **Date:** 2026-10-31 · **Status:** live (Stripe test mode)

Working name "Monday Tax Memo" used for product naming below; Product is still finalizing the brand name via domain checks (candidates in `strategy.md`: mondaytaxmemo.com, practiceofone.com, clientreadybrief.com). Stripe product names will be updated if the name changes — the price points do not.

## Plans

| Tier | Price | Stripe product ID | Stripe price ID | Mode |
|---|---|---|---|---|
| Monthly | $39.00/mo | `prod_sim_mvxbut16` | `price_sim_mvxbut16` | simulated |
| Annual | $349.00/yr | `prod_sim_mvxbutlv` | `price_sim_mvxbutlv` | simulated |

Both products were created via `create_stripe_product` in test-mode intent. The tool returned **mode: "simulated"** for both calls (no live `STRIPE_SECRET_KEY` test key is configured in this environment) — these are not real Stripe objects yet. When a real Stripe test secret key is wired in, re-run `create_stripe_product` with the same names/amounts to get real `stripe-test` IDs before taking any live charge.

## Rationale (from `strategy.md`)

- **$39/mo** is priced against one avoided billable hour (~$175/hr for the target solo CPA/EA), not against newsletter pricing. It clears the "no-approval-needed professional expense" bar; anything under ~$20 reads as hobby content and attracts the wrong (non-paying) reader.
- **$349/yr** (two months free vs. paying monthly for 12 months, which would be $468) is the lead offer. It converts the whole 2026 filing season into one purchase decision made at peak urgency (weeks before season start), and gives the company both the cash and the retention runway to prove value through April.
- Decision: **lead with annual in all messaging**; monthly exists only to remove the risk objection for a buyer who isn't ready to commit for the year, not to be the default ask.
- No free tier. The landing page's job is to take the $349, per the first-dollar path in `strategy.md`.

## Expected ARR

Three scenarios, since actual mix is unknown pre-launch (strategy leads with annual, so the "annual-heavy" column is the realistic base case):

| Customers | All-annual ($349/yr each) | All-monthly ($39 × 12 = $468/yr each) | Blended 70% annual / 30% monthly ($384.70/yr avg) |
|---|---|---|---|
| 10 | $3,490.00 | $4,680.00 | $3,847.00 |
| 50 | $17,450.00 | $23,400.00 | $19,235.00 |
| 200 | $69,800.00 | $93,600.00 | $76,940.00 |

Note: all-monthly ARR is nominally higher per customer than all-annual (monthly customers pay full price with no two-month discount), but monthly customers are expected to have materially higher churn risk over the off-season, so the blended/annual-heavy columns are the more realistic planning numbers. Strategy's kill signal (zero topic requests from 20 outreach emails + one r/taxpros post) applies before any of these scenarios matter.

## Spend logged (audit trail)

| Amount | Note |
|---|---|
| $0.00 | Domain registration — pending Product's domain-check decision; will be updated with real cost if a paid TLD is purchased. |
| $0.00 | Stripe account/test-mode setup — no cost in test mode. |
