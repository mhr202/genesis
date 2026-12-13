# Genesis

Build and sell a business from one sentence with a team of AI agents in Claude Code. Type
`/genesis:start <your idea>` and Atlas, the orchestrator, runs research, an independent critique, a
go/no-go decision, then a landing page, pricing and outreach, narrating each step in the chat. Type
`/genesis:status` to see where a venture stands. To find out whether an idea is worth building without building
anything, type `/genesis:validate <your idea>`: research with sources, an independent critique, a 14-criteria score
with its evidence coverage and a go/no-go decision, written up as a report. No idea yet? `/genesis:discover` finds some from evidence of
where people already pay or complain, matched to what you know and can reach, then screens and validates the best.

Install it from a Code chat in the Claude desktop app, or from `claude` in a terminal:

```
/plugin install genesis --marketplace mhr202/genesis
```

## What it runs

- **A local MCP server** (`server/actions.mjs`, run with `node`) that provides the agents' actions and keeps a
  hash-chained event log in `.genesis/genesis.db` in your project folder.
- **Hooks** (`hooks/*.mjs`) that gate those actions: anything that leaves your computer (publishing a page,
  sending email, taking a payment, spending money) waits for your approval in the chat; some actions are refused
  outright; and business agents cannot write outside the venture's folder. The hooks do nothing in a project
  until Genesis has been started there.
- **Ten agents and five skills** (start, validate, discover, status and rescore), and the research method the agents follow.

## What it sends or fetches

- `api.stripe.com`, only with a Stripe test key you put in `.env`, to create test prices you approve.
- `api.netlify.com`, only with a Netlify token you put in `.env`, to publish a landing page you approve.
- The web pages that research findings cite, with a plain GET request, to check that the source exists and
  says what was quoted. Turn this off with `GENESIS_SOURCE_FETCH=off`.
- DNS lookups, to check whether a domain name is taken.
- Data sources for research, only those you turn on in `.env` (all off by default): Hacker News
  (`hn.algolia.com`), GitHub (`api.github.com`), npm (`registry.npmjs.org`, `api.npmjs.org`) and Stack
  Exchange (`api.stackexchange.com`) with `GENESIS_DATA_PROVIDERS=free`, and DataForSEO (`api.dataforseo.com`, paid)
  with its login and password, within the amount you allow for each venture. Only keywords are sent.

Email goes only through the Gmail connector you connect in Claude, after your approval. Apart from these, the
plugin's own code sends nothing; the research agent also uses Claude's own web search and fetch tools. The author
runs no server and receives no data. See the
[privacy page](https://github.com/mhr202/genesis/blob/main/docs/PRIVACY.md) and the full
[README](https://github.com/mhr202/genesis#readme).

## Licence

MIT. Bundled packages and their licences are listed in THIRD_PARTY_LICENSES.txt.
