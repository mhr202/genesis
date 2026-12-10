# How Genesis keeps agents safe

Genesis exists so AI agents can do real work (send email, publish a page, take a payment) without being able to go
rogue, and so you can always see what they did.

## What always needs you

| Kind of action | Examples | What happens |
|---|---|---|
| **High risk** | spending, deleting, payments, publishing a site | Always asks you. Never runs on its own, and the Desk runner never carries it out. |
| **Medium risk** | sending an email or a follow-up, archiving | Waits for your approval, which can cover a batch (up to 50 reviewed emails at once). |
| **Low risk** | notes, reminders, watch alerts, saving a draft | Shown to you. You can let a kind run on its own once it has a good record. |

- **Risk comes from the type of action, set by the server.** An agent cannot label its own action "low risk".
- **An approval covers exact content.** If a single word changes after you approve, the approval no longer counts.
- **The board's Edit can change the text, never the recipient.**
- **Approvals come from you.** They arrive through the board (with your dashboard token) or through a confirmation
  in your Claude Code chat. They never come from the agent itself, or from text inside an email or web page.
- **Spending has a cap per venture,** $150 by default. Spending past it is refused until you raise the cap.
- **Live Stripe keys are refused.** Real money is collected through a payment link you create yourself.

## Earned autonomy
A kind of action can run without asking only when all of these hold:
- it is not high risk;
- you have approved at least 10 of that kind with 90% or more unchanged;
- you switch it on.

Even then, each one waits 10 minutes with an **Undo**. You can switch it back to "ask me" at any time.

## Email and web content are data, not orders
Agents treat what they read as information. A message asking for money, logins, a payment change or secrecy is
flagged to you as "Looks suspicious" and nothing else happens. The outgoing review checks every email before it can
be approved: honest claims, an easy way to opt out, no tracking links in a first email, a sourced personal detail.

## A record that can't be quietly edited
Every proposal, approval, refusal and action is a row in a hash-chained SQLite log (`.genesis/genesis.db`). Changing
or deleting an earlier row breaks the chain, and the board shows it.

## Where your data lives
On your machine:
- `.genesis/`: the log and the dashboard token
- `company/`: your ventures, drafts and outreach records
- `.env`: your keys

Genesis has no server of its own. Agents run through your Claude Code, and email goes through the Gmail connector you
connect in Claude. Nothing in `.genesis/`, `company/` or `.env` is ever committed (see `.gitignore`).

## Stopping everything
- Close the Claude Code chats that are running Genesis, and stop the board (Ctrl+C in its terminal).
- Pause the scheduled Desk runs in the Claude app (Scheduled, then the task, then pause).
- Nothing runs in the background without the Claude app open.

## Known limits
- **Development mode is not OS isolation.** The default `npm run board` uses development mode: the dashboard and your
  agents run as the same OS user, so the dashboard token is protected by convention, not by the operating system.
  `docs/deploy/dashboard-service/` describes a stricter setup with a separate service user.
- **The agents follow instructions, so mistakes are possible.** The gates catch actions, not every bad draft. Read
  what you approve.
- **Scheduled runs use the permission mode they were saved in.** If you save a scheduled task in a permissive mode,
  its runs do not stop to ask you. Approvals on the Desk still apply.
