# Strategy — locked model

**Owner:** Vera (strategy) · **Date:** 2026-10-31 · **Status:** locked

## 0. Verdict on the idea

The idea is **viable but the hypothesis as written is too soft**. "What changed in regulation this week" competes with a wall of free, good content: IRS Newsroom and e-News for Tax Professionals, Journal of Accountancy, Tax Notes' free tier, a dozen free practitioner podcasts and newsletters, and r/taxpros itself. Solo practitioners do not lack *information*. Nobody pays $39/month to be told the IRS published something.

What they lack is **the work that comes after the information**: deciding which of their own clients it touches, and writing the email that explains it to those clients without creating liability. That is unbilled, un-delegatable, Sunday-night work.

**Nearest strong adjacent version — and the one we are building:** the brief ships with the *output*, not just the input. Every issue includes a copy-paste, client-ready email written in plain English, plus a "does this hit you" filter keyed to client type. We are not selling news. We are selling the hour the solo practitioner would have spent turning news into client communication.

Timing is the unlock: the 2026 filing season is the first full season under the 2025 tax law changes. Every solo practitioner has a backlog of clients who need to be told something before January.

---

## 1. Customer

**Solo CPAs and EAs running a one-person practice with 30–100 individual and small-business returns, preparing for the 2026 filing season — no staff, no research subscription, and a client base that emails them with questions they have to answer for free.**

The nameable pain: *"I know the rules changed. I don't know which of my 60 clients it changes, and I don't have time to write 60 explanations before January."*

Who this is **not**: firms with 2+ staff (they delegate research), bookkeepers without filing authority (no liability exposure, won't pay), and anyone with a CCH/Checkpoint seat (already covered).

Why they pay and the big players don't serve them: a one-person practice is too small for a $3k/yr research platform and too professionally exposed to wing it. They are the gap.

## 2. Offer

**A 5-minute Monday email that names the one thing that changed for a solo tax practice this week, tells you which of your clients it hits, and hands you a copy-paste client email you can send today.**

Why it is worth paying for *this week*: with the 2026 season weeks out, every issue between now and January converts directly into a client email the subscriber would otherwise have to draft themselves. At a $175/hr billing rate, one avoided hour per month pays for the year. The first issue is useful within ten minutes of arriving — there is no ramp, no setup, no onboarding.

Each issue, fixed structure (this is the product spec Product should build against):
1. **What changed** — one item, 100 words, cited to the primary source.
2. **Who it hits** — the client profile it touches (e.g. "clients with tipped employees", "Schedule C under $400k").
3. **Your one action this week** — a single imperative sentence.
4. **Client email, ready to send** — 120 words, plain English, no liability-creating promises, subject line included.
5. **On the radar** — two lines on what is coming, so nothing is a surprise.

## 3. Pricing

| Tier | Price | Rationale |
|---|---|---|
| **Monthly** | **$39/mo** | Priced against one billable hour (~$175), not against newsletters. $39 is a no-approval-needed professional expense; under $20 signals hobby content and attracts the wrong reader. |
| **Annual** | **$349/yr** | Two months free. Buys the whole 2026 season in one decision at the moment of maximum urgency — and gives us the cash and the retention window to prove the product through April. |

Decision: lead with annual in all pre-season messaging; monthly exists to remove the risk objection, not to be chosen.

## 4. First channel

**r/taxpros on Reddit** — roughly 40k practitioners, overwhelmingly small and solo firms, free, and already using the subreddit to ask exactly the questions our product answers. Nowhere else do this many of them gather at zero cost. (Facebook practitioner groups are second; LinkedIn is too diffuse and too slow for a 2026-season window.)

The subreddit punishes promotion, which is the right constraint: we earn attention by doing the work in public. **The play is to post one complete issue as a free gift, with no link in the body.**

**The message to post:**

> **I wrote the client email for the [specific 2026 change] so you don't have to — steal it**
>
> Solo EA here. I kept getting the same question from clients about [change], and kept rewriting the same answer badly. So I wrote it once, properly. Posting the whole thing because I know half of you have this sitting in your inbox right now.
>
> *Who it hits:* [client profile]
> *Your one action:* [single sentence]
> *Client email, ready to send:* [full 120-word draft, inline]
>
> If this is useful I'll do one a week through the season. Tell me what you want covered next and I'll write that one.

Then: answer every comment, write the thing people asked for, and put the link only in profile and in replies to people who ask for it. The ask is for topic requests, not signups — requests are the qualification signal, and the people who reply are the first-dollar list.

## 5. Candidate names (Product to check `.com`)

| Name | Domain to check | Note |
|---|---|---|
| **The Monday Memo** | `mondaytaxmemo.com` | Says the format and the cadence; "memo" reads professional, not media. First choice. |
| **Practice of One** | `practiceofone.com` | Names the customer exactly; strong brand, weaker at explaining the product. |
| **Client Ready** | `clientreadybrief.com` | Names the actual benefit — the email is ready to send. Best if the other two are taken. |

## 6. The first-dollar path

Shortest realistic sequence. Target: paying customer within 7 days.

1. **Write issue #1 for real** — one 2026 change, full five-part structure, client email included. This is the product, the sample, and the channel post in one artifact. (Product, day 1)
2. **One-page landing site**: the full issue #1 visible on the page with nothing gated, the two prices, one Stripe checkout button each. No free tier, no email-capture-first — the page's job is to take $349. (Product + Finance, day 1–2)
3. **Post issue #1 to r/taxpros**, body complete and unlinked, exactly as written above. (Growth, day 2)
4. **In parallel, 20 direct emails** to solo CPAs/EAs found via state board licensee lists and one-person-firm websites — issue #1 pasted into the body, one line: "I'm doing this weekly through the season, $349 for the year, reply and I'll send you the link." (Growth, day 2–3)
5. **Answer every reply personally**, same day. Anyone who asks a question gets the question answered for free *and* a Stripe link. (Ops, day 2–6)
6. **The first dollar comes from the warmest single reply**, not from traffic — a direct checkout link sent to a named person who asked for the next issue. Offer annual; take monthly without arguing. (Finance, day 3–7)
7. **Then deliver issue #2 on the next Monday, without fail.** Retention starts at issue two, and the first customer is also the first testimonial.

**Kill signal:** if 20 direct emails and one r/taxpros post produce zero topic requests, the pain is not acute enough to pay for and we pivot the format (practice-management, not regulation) rather than the price.
