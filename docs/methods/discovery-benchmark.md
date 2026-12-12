# Discovery benchmark

How to tell whether `/genesis:discover` gives better ideas than asking a model for "a business idea". Run it before
changing the discovery skill, and after.

## The test
In an empty project with the plugin installed, run discovery for three made-up founders, each in its own chat. Choose
**Shortlist + validate the top 3**.

| Profile | What to type after `/genesis:discover` | Answers |
|---|---|---|
| Accountant | `I'm a CPA at a mid-size firm, I know small-business tax and bookkeeping` | Side hustle; a business; up to $500; steady side income; finance and accounting; past clients; businesses; low risk |
| Nurse | `I'm an ER nurse, I know hospital workflows and patient paperwork` | Side hustle; a business; nothing; income within 30 days; health care; a professional network; any; low risk. Won't do: anything that gives medical advice |
| Shopify developer | `I build Shopify stores for clients` | Full time; either; up to $5,000; something that could get big; software and tech; past clients; businesses and developers; high risk |

The three differ on every layer that moves the screen (commitment, model, budget, goal, risk), so their shortlists
should differ too. The Shopify developer's "either" lets open-source ideas compete with commercial ones.

**The baseline.** In a fourth chat, for each profile, ask Claude for three business ideas with no research, as anyone
would. Then validate each one with `/genesis:validate <idea>` at quick depth, after renaming the venture to start with
"Baseline" (`begin_sprint` name, for example "Baseline nurse 1").

## Grade it
```
node scripts/discover-benchmark.js --project <that project>
```

| Check | Passes when |
|---|---|
| Evidence | Every idea cites a signal (the server enforces this; the report confirms it) |
| Signals | Each run has signals of all three kinds: spending, forced and voice |
| Generic | No kept idea is flagged as generic |
| Personal | The most similar pair of ideas from different profiles scores 0.5 or less |
| Fit | No kept idea breaks its founder's budget, hours, model or customer type (the server refuses them; the report confirms none slipped through) |
| Better than a brainstorm | The funnel's share of PROCEED or VALIDATE CHEAPLY verdicts is higher than the baseline's |

The last check is the one that matters. If the funnel doesn't beat the baseline, the extra steps are not paying for
themselves.

## Cost
The full test is three discovery runs (about five quick validations each) plus nine baseline validations: roughly 25
quick validations' worth of tokens. Run it when the discovery skill changes, not on every commit.
