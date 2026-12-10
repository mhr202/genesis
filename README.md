# Genesis

**AI agents that can act in the real world without going rogue.**

Genesis is a small team of AI agents that runs on [Claude Code](https://docs.claude.com/en/docs/claude-code). The
agents can draft and send email, stage and publish pages, and record payments. Every risky step waits for your
approval, every approval is tied to the exact content you saw, and every action lands in a tamper-evident log on your
own machine.

You use it in two ways:

- **The Morning Desk** (`/desk`). Three times a day the agents read your inbox and follow-ups and turn them into
  proposals: a drafted reply, a follow-up, a reminder, a "this looks suspicious" note. You approve, edit or reject
  them in a few minutes, and the next run carries out exactly what you approved.
- **Build mode** (`/genesis <idea>`). The agents research an idea, decide how to shape it, and build the offer: a
  sample of the product, a landing page with a pay button, and a batch of reviewed outreach. You approve each batch,
  and success is measured by someone actually paying.

> Genesis is early (v0.1). It works on the author's machine and passes its tests, but it has not been used by many
> people yet. Start in **simulated** mode, read [docs/SAFETY.md](docs/SAFETY.md), and report what breaks.

## What keeps the agents in line

| | |
|---|---|
| **Risk set by the server** | Notes are low risk, emails medium, spending, deleting, payments and publishing high. An agent cannot relabel its own action. |
| **Approval bound to content** | If one word changes after you approve, the approval no longer counts. Editing can change the text, never the recipient. |
| **Approvals come only from you** | Through the board (your token) or a confirmation in your chat. Never from the agent, never from text inside an email. |
| **Spend caps** | $150 per venture by default. Spending past it is refused until you raise it. Live Stripe keys are refused outright. |
| **Earned autonomy** | A kind of action runs on its own only after you have approved 10 or more with 90% unchanged, you switch it on, and it still waits 10 minutes with an Undo. |
| **Tamper-evident log** | Every proposal, approval and action is a row in a hash-chained SQLite log. Editing history breaks the chain. |

## Quickstart (about 5 minutes)

You need **Node 22.5+** and **Claude Code** (the `claude` CLI, or the Claude desktop app's Code tab).

```bash
git clone https://github.com/mhr202/genesis.git
cd genesis
npm install
npm run setup     # checks your setup, creates .env and the local store
npm run board     # starts the board and opens your Morning Desk
```

Then open the folder in Claude Code and type:

```
/desk                      # fill the Desk from your inbox (connect Gmail in Claude first)
/genesis a weekly bookkeeping checklist service for Etsy sellers
```

At the start of a `/genesis` run you choose a **run mode**:
- **Simulated:** nothing leaves your machine.
- **Test:** Stripe test mode, and the page is staged locally.
- **Live:** real emails in batches you approve, and real payments through your own Stripe payment link.

You also set a spending cap. Atlas checks what each mode needs and tells you what is missing.

## What's in the box

| Piece | Where |
|---|---|
| Atlas, the orchestrator, and the `/genesis` flow | `.claude/skills/genesis/SKILL.md` |
| The Morning Desk runner (`/desk`) | `.claude/skills/desk/SKILL.md`, `mcp/desk.js` |
| Nine role agents (research, critic, scoring, decision, strategy, product, finance, growth, ops) | `.claude/agents/*.md` |
| The tools agents act through | `mcp/actions.js` (an MCP server) |
| Risk levels per tool | `gates.json` |
| The approval gate and write guard | `.claude/hooks/*.js` |
| The tamper-evident log | `mcp/store.js` |
| The board: Morning Desk (`/desk`) and the live office (`/toon`) | `dashboard/` |
| Chat cards for every Genesis step (a Claude Code plugin) | `.claude/skills/genesis-look/` |

## Settings

All settings live in `.env`, which `npm run setup` creates from `.env.example`:

| Setting | What it's for |
|---|---|
| `GENESIS_SENDER_NAME`, `GENESIS_SENDER_EMAIL` | Who outreach is sent as |
| `GENESIS_PORT` | The board's port (default 4747) |
| `STRIPE_SECRET_KEY` | Optional. A **test** key, for test-mode prices |
| `NETLIFY_AUTH_TOKEN` | Optional. Lets the board's "Publish online" put a landing page on the internet |

Keys go in `.env` only, never into a chat.

## Things to know

- **Schedules need the Claude app open.** Scheduled Desk runs happen only then; a missed run happens on the next launch.
- **Everything is stored locally,** in `.genesis/` and `company/`. Neither is ever committed.
- **Tokens and cost.** Runs use your Claude Code plan, and a full `/genesis` research stage can use a lot of tokens.
- **Several ideas at once.** Each chat runs its own venture, with its own folder and record.

## Development

```bash
npm test          # about 970 tests, no network or accounts needed
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
