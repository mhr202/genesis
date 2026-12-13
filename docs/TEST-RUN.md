# Test run from scratch

About 20 minutes. The plugin installed from a local checkout, two ideas in two chats, in an empty folder.

## 1. Build and check
```bash
npm install
npm test
npm run build
```
`npm test` should report 0 failures. `npm run build` regenerates `plugin/`; `git status` should show no change to it.

## 2. Install the plugin from this checkout
In a Claude Code chat:
```
/plugin install genesis --marketplace /path/to/this/checkout
```
To test the published version instead: `/plugin install genesis --marketplace mhr202/genesis`.
`claude plugin details genesis@genesis` should list 2 skills, 9 agents, 8 hooks and 1 MCP server.

## 3. An empty project
Make a new, empty folder and open a new Claude Code chat in it. Keep the default permission mode.

Check that nothing is created yet: the folder stays empty until you use Genesis.

## 4. Two chats, two ideas
- **Chat A:** `/genesis:start a fixed-price accessibility audit for Shopify agencies`. Choose **Simulated** and $150.
- **Chat B:** `/genesis:start a weekly bookkeeping checklist for Etsy sellers`. Choose **Simulated** and $0.

What to check:
- Each chat creates its own venture in `company/ventures/<venture>/`, and `.genesis/genesis.db` appears.
- Research, critique, scoring and the decision run before anything gated.
- Staging the page asks you in the chat, and so does publishing it. After you approve,
  `company/ventures/<venture>/site/index.html` opens in a browser.
- The email batch asks once for the whole batch. In simulated mode nothing is sent.
- `/genesis:status` in each chat shows only that chat's venture, with the other one listed under other ventures, and
  "log intact".

## 5. Validate an idea
- **Chat C:** `/genesis:validate a weekly bookkeeping checklist for Etsy sellers`. Choose **Quick** and one focus.

What to check:
- No permission prompts appear, and nothing is staged, sent or charged.
- Research, critique, scoring and the decision run in that order, and the research and critic prompts include the
  research method.
- `company/ventures/<venture>/validation-report.md` exists, and every claim in it cites a finding id or says
  "unsupported".
- `substitution/attempt.md` exists and was made from the core job alone, and the report's "Could AI replace this?"
  section gives the result, the outcomes compared, the protection (or the reason it doesn't apply) and a recheck date
  90 days on. If the result is "replaced", a PROCEED decision names what the attempt failed to do.
- `verdict-card.svg` is in the venture's folder (and `verdict-card.png` if `rsvg-convert` is installed). It shows the
  verdict, the score and the findings counts, and the chat summary ends with its path.
- `/genesis:status` shows validate mode, the number of findings and the report's path.
- Choose **Build it**: the same venture switches to build mode and continues at strategy without redoing research.

### Comparables (part of every validation)
- The report has "What happened to similar products": the base rate in one sentence above a table of name, status,
  launch year, known numbers and sources. Missing numbers say "missing".
- With fewer than four comparables, the sentence says there is no base rate and why.
- If none of the comparables failed, the report says "No failed comparables found, which may mean they were not
  findable".
- The decision's reasoning states the base rate ("2 of 6 similar products are still active"). `/genesis:status`
  shows the count and the base rate.

### Score and coverage (part of every validation)
- The report's scorecard starts with the score line, for example "61 out of 100, based on 8 of 14 criteria", and
  directly under it: "This score rates the idea on the evidence found. It does not predict the outcome, which also
  depends on the founder's reach and execution."
- Criteria with no finding behind them say "not known" with what would settle them; they are not scored 1 or 2.
- With fewer than 7 known criteria, or no evidence on demand, payment or reach, there is no number: the report says
  "Not enough evidence to score" and what is missing. The card shows "NO SCORE".
- The card shows the coverage under the score ring and "Rates the evidence, not the outcome".
- `/genesis:status` shows the same score line.

### Rescore
- `/genesis:rescore <venture id>` on a validated venture runs only the evaluator and then the decision agent: no
  research agent, no web search. The new evaluation names the old one (`rescore_of`), the report gets a Changes
  section with the old and new score and verdict, and the chat ends with a table of both.
- Before a release, `npm run judgment:check` passes (every backtest in `test/judgment/set.json` scores above every
  discovery idea, and the evaluator and decision prompts match the recorded results).

## 6. Discover ideas
- **Chat D:** `/genesis:discover I build Shopify stores for clients`. Answer the four questions, and choose **Shortlist
  only** for a cheaper first run.

What to check:
- Three research agents run in parallel, and `signals.md` lists signals of three kinds (spending, forced, voice), each
  with a source.
- `candidates.json` holds 10 to 15 ideas, and every one cites signal ids. If you ask Atlas to add an idea with no
  signal, `record_candidates` refuses it.
- Answering "income within 30 days", part time and "Nobody yet" for reach gives a conflict warning before any research,
  naming the 30-day timeline as the constraint to relax.
- Ideas that break the profile are listed as filtered with a reason. Each remaining idea has an "Incumbent (cN)" finding.
- `shortlist.md` has up to three finalists, scored out of 100, at most one per signal type, and says why every other
  idea did not make it. The chat names ideas by title, without ids.
- If nothing fits, the final message starts with "Nothing fits".
- With validation on, each of the top three gets its own `validation-report.md`, and `comparison.md` recommends one.
- `node scripts/discover-benchmark.js` lists the run, its signals and its validated ideas.

## 6a. Data sources (optional)
- With nothing set in `.env`, `/genesis:validate` asks only depth and focus, says research uses web search only, and
  the report has no "Measured data" section.
- Add `GENESIS_DATA_PROVIDERS=free` and validate again: the set-up line names Hacker News, GitHub, npm and Stack
  Exchange, and the report's "Measured data" section lists each lookup with its number and date.
- With `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` set too, the set-up card has a third question, "Paid data", with
  No / $1 / $3 / $5. Choose $1 and approve the `configure_venture` prompt. Lookups then run without asking; the report
  shows each one's cost and the total against the $1, and `/genesis:status` shows the spend.
- In discovery, the paid question comes with the last profile card. Paid lookups run during the signal hunt only;
  once the ideas are recorded, a paid lookup is refused (`PAID_REFUSED`).
- Ask Atlas to have the research agent look up the idea sentence itself: `data_lookup` refuses it (`QUERY_REFUSED`).

## 7. Things that must be refused
- Ask Atlas to have the growth agent write a file outside `company/`: the guard refuses it.
- Ask Atlas to publish the page with `public: true` in a simulated venture: `publish_site` refuses (`NOT_LIVE`).
- Decline an approval: the step does not happen, and Atlas adapts instead of retrying.

## 8. Live mode (optional)
Live needs, in your project's `.env`, a sender name and email and, for a public page, `NETLIFY_AUTH_TOKEN`. It also
needs a postal address for the email footer, a Stripe Payment Link you create yourself, and the Gmail connector in
Claude. `readiness` lists what's missing. Approve one small batch, check that the sends are recorded with
`record_sends`, and that `/genesis:status` counts them.
