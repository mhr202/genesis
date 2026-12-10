# Company plan

**Thesis (locked by Vera):** Solo practitioners don't lack information — free sources cover "what changed." They lack the hour to turn it into client communication. The brief ships the *output*: the change, which client profile it hits, the one action, and a copy-paste client email.

**Customer:** Solo CPAs / EAs, 30–100 returns, no staff, no research subscription, prepping the 2026 filing season.

**Offer:** A 5-minute Monday email — one change, who it hits, one action, a 120-word client email ready to send.

**Pricing:** $39/mo · $349/yr (lead with annual). **Channel:** r/taxpros — post a full issue free, ask "what should I cover next"; requests are the first-dollar list.

**Name candidates:** mondaytaxmemo.com · practiceofone.com · clientreadybrief.com (Product checks).

## Sprint — zero to first dollar

| # | Stage | Owner | Output | Status |
|---|---|---|---|---|
| 1 | Plan | Atlas | this file | done |
| 2 | Strategy | Vera | locked model: segment, offer, prices, channel, 3 names → `strategy.md` | done |
| 3 | Product | Iris | name (domain-checked), landing page, 3 sample issues → `site/`, `deliverable/` · **gate: deploy_site** | done — site live at localhost:4747/site/ |
| 4 | Finance | Ledger | Stripe test products, `pricing.md` | done (simulated — no test key) |
| 5 | Growth | Dash | 20-prospect list, 5 drafted emails · **gate: send_email** | done — 5 sent (simulated), 2 replies |
| 6 | Ops | Milo | reply drafts, `faq.md`, first ready-to-pay customer | done — fixed-fee EA, Annual $349 |
| 7 | First dollar | Ledger | **gate: charge_customer** | done — $349.00 (simulated) |

## Decisions log
- Strategy: rejected "news digest" angle (loses to free sources). Product = the client-ready output. Annual-first pricing. Kill signal: zero topic requests from 20 emails + one post.
- Product (2026-10-31): Name locked to **The Monday Memo** / `mondaytaxmemo.com` — domain check returned "likely-available", and it was the strategy doc's first choice (says the format + cadence, reads professional). `practiceofone.com` came back taken; `clientreadybrief.com` was also likely-available but kept as backup/fallback name only.
