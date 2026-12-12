# Privacy

Genesis is open-source software that runs on your own computer inside Claude Code. Its author runs no
server, collects no analytics and receives none of your data.

## What Genesis stores

Everything Genesis records stays in the project folder you run it in:

- `.genesis/genesis.db` holds the event log (decisions, approvals, research notes, spend, payments recorded).
- `company/` holds each venture's files: plans, drafts, pages, outreach lists.

Nothing is deleted automatically. Delete those two folders to remove it all.

## What leaves your computer

Only these, and only when you set them up:

| Where it goes | When | What is sent |
|---|---|---|
| `api.stripe.com` | You put a Stripe **test** key in `.env` and approve creating a price | Product name and price |
| `api.netlify.com` | You put a Netlify token in `.env` and approve publishing a page | That landing page's HTML |
| Web pages cited as research sources | The research agent records a finding with a source URL | A plain GET request to check the page exists and contains the quoted text (set `GENESIS_SOURCE_FETCH=off` to turn this off) |
| DNS | Checking whether a domain name is taken | The domain name |

### Data sources for research

Research can look up measured numbers from the sources below. All are **off** until you turn them on in `.env`:
`GENESIS_DATA_PROVIDERS=free` turns on the free ones, and DataForSEO is on when its login and password are there.
Only keywords and short search phrases are sent. Genesis refuses, in code, to send the idea sentence, your founder
profile, file contents, email addresses, web addresses or anything from its log.

| Source | Host | What is sent | What comes back | Costs money |
|---|---|---|---|---|
| DataForSEO (Google Ads search volume) | `api.dataforseo.com` | 1 to 20 keywords, a country and a language, with your DataForSEO API login and password | Monthly Google searches, cost per click, advertiser competition and 12 months of searches per keyword | Yes: about $0.09 a lookup (DataForSEO's price on 12 Dec 2026), only within the amount you allow for each venture, and counted against its spend cap |
| Hacker News search | `hn.algolia.com` | One search phrase | Number of matching stories and the top 5, with points, comments and dates | No |
| GitHub repository search | `api.github.com` | One search phrase | Number of matching public repositories and the 5 most starred, with open issues, last push, licence | No |
| npm | `registry.npmjs.org`, `api.npmjs.org` | One search phrase, then the names of the packages found | Number of matching packages and the top 5, with last month's downloads | No |
| Stack Exchange | `api.stackexchange.com` | One search phrase and the site to search | The top 5 matching questions with score, answers, views and date | No |

Every lookup, its result and its cost are recorded in the log (`list_data_lookups` shows them). Your DataForSEO login
and password are sent only to DataForSEO and are never written to the log or to `company/`.

Email is sent only through the Gmail connector you connect in Claude, never by Genesis itself, and every
send waits for your approval in the chat. Prospect lists you build may contain names and work email
addresses; they stay in `company/` on your computer.

Your chats themselves are handled by Claude under Anthropic's own privacy policy.

## Keys

Keys go in the project's `.env` file. Genesis never asks for them in the chat and never writes them to its log.

## Contact

Questions or problems: open an issue at https://github.com/mhr202/genesis/issues.
