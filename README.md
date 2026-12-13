# Genesis

**Build and sell a business from one sentence, with AI agents that ask before they act.**

Genesis is a [Claude Code](https://docs.claude.com/en/docs/claude-code) plugin. You give it one sentence:

```
/genesis:start a weekly bookkeeping checklist service for Etsy sellers
```

Atlas, the orchestrator, hands the work to ten role agents. They research the idea, challenge it, score it and
decide how to shape it. Then they build the offer: a sample of the product, a landing page with a price and a pay
button, and a batch of reviewed outreach emails. Success is measured by someone actually paying.

Only want to know whether an idea is any good? `/genesis:validate <idea>` researches it with sources, has a critic
challenge the research, scores it on 14 criteria (counting only those with evidence, and saying how many) and gives a
go/no-go verdict in a written report. Nothing is built,
sent or charged.

No idea yet? `/genesis:discover` finds some from evidence: where people already pay, are forced to act, or ask for
help, in the fields you know. It screens about a dozen ideas, validates the best three and lets you pick one to build.

Everything that leaves your machine waits for your approval in the chat. Every approval and action lands in a
tamper-evident log in your project folder.

> Genesis is early (v0.4). It passes its tests, but few people have used it yet. Start in **simulated** mode, read
> [docs/SAFETY.md](docs/SAFETY.md), and please report what breaks.

## Install

You need **Claude Code** 2.1.275 or newer (the `claude` CLI, or the Claude desktop app's Code tab) and **Node.js 22.5
or newer**.

In a Claude Code chat, run this one command:

```
/plugin install genesis --marketplace mhr202/genesis
```

Or, from a terminal:

```bash
claude plugin install genesis --marketplace mhr202/genesis
```

Then open a **new** chat, in the folder you want the venture's files to live in, and type `/genesis:start`.

> **In the Claude desktop app,** use the command above in a Code chat. The app's **Customize › Plugins** page adds
> marketplaces through the Claude GitHub App rather than directly from GitHub, and it can answer "marketplace not
> found" for this public repository. Genesis also needs its hooks and its local action server, which run in Claude Code.
>
> **If the command isn't available,** update Claude Code (`claude update`), or paste this into a Code chat and approve
> the command it runs: *Run `"$CLAUDE_CODE_EXECPATH" plugin install genesis --marketplace mhr202/genesis` and show me
> the output.*

To update later: `claude plugin marketplace update genesis`. To remove: `claude plugin uninstall genesis@genesis`.

## Use

| Command | What it does |
|---|---|
| `/genesis:start <idea>` | Starts a venture from one sentence and runs it to a first sale |
| `/genesis:validate <idea>` | Researches an idea and decides whether it's worth building, without building anything: findings with sources, what happened to five to eight similar real products (with a base rate: how many are still active and how many show paying customers), a substitution test (could a buyer just ask a general AI assistant to do this?), an independent critique, a 13-criteria score, a verdict, and a report in the venture's folder. Choose **quick** (about 10 to 15 findings) or **deep** (25 to 40, every question checked against two independent sources). It ends with a shareable verdict card, a 1200x630 image in the venture's folder (SVG, plus PNG if `rsvg-convert` is installed), which never leaves your machine. Afterwards you can build it, dig deeper on one question, or compare it with other ideas you've validated |
| `/genesis:discover [about you]` | For when you have no idea. Asks about your commitment (side hustle, part-time or full time), whether you want a business or an open-source project, how much you'll invest, your goal, field, reach, customers, risk, country, skills, income target and what you won't do. Before any research it checks your answers for combinations that rarely work (for example income within 30 days, part time, with no audience) and asks whether to relax one. Ideas that break your profile are filtered with the reason, ideas a platform already offers free are dropped, and up to three finalists are picked, one per kind of evidence. If nothing fits, it says so plainly, names the constraint that blocked most ideas, and offers a narrower rerun. Then it finds signals (what people already pay for, deadlines that force them to act, public requests), turns them into 10 to 15 ideas that each cite a signal, screens them, validates the top three and compares them. Choose **shortlist only** to stop at the ranked shortlist, at about a third of the cost |
| `/genesis:status` | Shows where the venture stands: stage, decision, page, emails, spend, revenue, approvals waiting, log health |
| `/genesis:rescore <venture ids>` | Rescores validated ventures on the findings already recorded: reruns only the evaluator and decision agents, with no new research, and shows the old and new score and verdict. |

At the start, Genesis asks for a **run mode** and a **spending cap**:
- **Simulated:** nothing leaves your machine. Start here.
- **Test:** Stripe test mode for prices. The landing page is published on your machine only.
- **Live:** real emails from your own mailbox in batches you approve, the landing page on the internet, and real
  payments through your own Stripe payment link.

Genesis checks what the mode you chose needs and tells you what's missing.

Each chat runs one venture, so you can run several ideas at once in separate chats. A venture's files live in
`company/ventures/<venture>/` in your project: the plan, research, pricing, drafts and the published page.

## What keeps the agents in line

| | |
|---|---|
| **Trust levels** | Every tool is auto, gated or prohibited (`gates.json`), enforced by a hook before it runs. An agent cannot change its own level. |
| **You approve in the chat** | Staging and publishing a page, sending a batch of email, changing the cap or payment link, and recording a payment each stop for your approval. |
| **Approval bound to content** | A page is published only if its bytes still match the fingerprint you approved. An email batch is approved as written. |
| **A decision first** | Nothing gated runs until the venture has a recorded decision. A REJECT blocks it. |
| **Spending cap** | $150 per venture by default. Spending past it is refused until you raise it. Live Stripe keys are refused outright. |
| **Agents stay in their folder** | Business agents cannot run shell commands, and can write only inside their venture's folder. |
| **Tamper-evident log** | Every approval and action is a row in a hash-chained SQLite log (`.genesis/genesis.db`). Editing history breaks the chain. |

## Settings

Put keys in a `.env` file in your project folder (see [.env.example](.env.example)), never in the chat:

| Setting | What it's for |
|---|---|
| `GENESIS_SENDER_NAME`, `GENESIS_SENDER_EMAIL` | Who outreach is sent as |
| `STRIPE_SECRET_KEY` | Optional. A Stripe **test** key, for test-mode prices |
| `NETLIFY_AUTH_TOKEN` | Optional. Lets a live venture's approved landing page go on the internet |
| `GENESIS_DATA_PROVIDERS` | Optional. `free` lets research look up numbers from Hacker News, GitHub, npm and Stack Exchange (no keys). Off by default |
| `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | Optional, paid. Google search volume and cost per click from DataForSEO, about $0.09 a lookup. Atlas asks once per venture how much it may spend (nothing, $1, $3 or $5) |

Live email goes through the Gmail connector you connect in Claude.

## Things to know

- **Keep Claude Code in its default permission mode while Genesis runs.** Approvals are Claude Code permission
  prompts. A permissive mode, such as bypass permissions, can let a gated step through without asking you.
- **Tokens and cost.** Runs use your Claude Code plan, and a full research stage uses a lot of tokens.
- **Everything stays local** in `.genesis/` and `company/` in your project. Add both to that project's `.gitignore`
  if it's a git repository.
- **What leaves your computer** is listed in [docs/PRIVACY.md](docs/PRIVACY.md): Stripe and Netlify only with your keys
  and approval, plus a plain check of each web page a research finding cites, plus keywords sent to the data sources
  you turn on (never your idea sentence or profile).
- **Nothing runs in the background.** A venture moves only while a chat is working on it.

## Development

The plugin in [plugin/](plugin) is generated from the sources in this repository:

| Piece | Source |
|---|---|
| `/genesis:start` and `/genesis:status` | `.claude/skills/genesis/`, `.claude/skills/genesis-status/` |
| The ten role agents | `.claude/agents/*.md` |
| The tools the agents act through (an MCP server) | `mcp/actions.js` |
| Trust levels | `gates.json` |
| The gate, the write guard and the logging hooks | `.claude/hooks/*.js` |
| The tamper-evident log | `mcp/store.js` |

```bash
npm install
npm test          # about 770 tests, no network or accounts needed
npm run build     # regenerates plugin/ after you change a source
```

Opened in Claude Code, this repository also runs Genesis directly from the sources: `/genesis <idea>`.

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
