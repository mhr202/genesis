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

Email is sent only through the Gmail connector you connect in Claude, never by Genesis itself, and every
send waits for your approval in the chat. Prospect lists you build may contain names and work email
addresses; they stay in `company/` on your computer.

Your chats themselves are handled by Claude under Anthropic's own privacy policy.

## Keys

Keys go in the project's `.env` file. Genesis never asks for them in the chat and never writes them to its log.

## Contact

Questions or problems: open an issue at https://github.com/mhr202/genesis/issues.
