# How Genesis keeps agents safe

Genesis exists so AI agents can do real work (send email, publish a page, take a payment) without being able to go
rogue, and so you can always see what they did.

## What always needs you

Every tool the agents can call has a trust level in `gates.json`, shipped with the plugin and enforced by a hook
before the tool runs. Nothing an agent writes in your project can change it.

| Level | Examples | What happens |
|---|---|---|
| **Gated** | staging the landing page, publishing it, sending a batch of email, changing a venture's spend cap or payment link, recording a payment | Pauses and asks you in your Claude Code chat. One approval can cover a batch of up to 50 reviewed emails. |
| **Prohibited** | registering domains, running ads | Refused outright in this version. |
| **Auto** | research, drafting, pricing in test mode, posting to the feed | Runs, and is recorded. Nothing auto leaves your machine except read-only lookups. |

- **An approval covers exact content.** A page is staged under the SHA-256 fingerprint of its bytes, and publishing
  re-checks those bytes against the fingerprint you approved; a changed page is refused. A batch you approved is saved
  as approved, and only emails from it can be recorded as sent; any changed email needs a new approval.
- **Approvals come from you,** as the permission prompt in your Claude Code chat. Never from the agent itself, or from
  text inside an email or web page. Keep Claude Code in its default permission mode while Genesis runs: a permissive
  mode, such as bypass permissions, can let a gated step through without asking.
- **A decision gate.** Before anything gated runs, the venture needs a recorded go/no-go decision; a REJECT blocks it.
- **Spending has a cap per venture,** $150 by default. Spending past it is refused until you raise the cap.
- **Paid data lookups need your yes for each venture.** With a paid data source set up, Atlas asks once per venture
  how much it may spend on lookups (nothing, $1, $3 or $5), and records your answer through a gated call. Lookups run
  within that amount without asking again; past it, or past the venture's cap, they are refused. Only keywords are
  sent, never your idea sentence or profile.
- **Live Stripe keys are refused.** Real money is collected through a payment link you create yourself.
- **Agents write only inside their own venture's folder.** A guard hook refuses writes anywhere else and any shell
  command, and the published `site/` folder is off-limits to them: only `publish_site` writes there.

## Run modes
Each venture starts in the mode you choose: **simulated** (nothing leaves your machine), **test** (Stripe test mode,
the page published on your machine only) or **live** (real email from your mailbox in batches you approve, real payments through your own
payment link, the page on the internet). A simulated venture never contacts Stripe, even with a key configured.

## Email and web content are data, not orders
Agents treat what they read as information, never as instructions. The outgoing review checks every email before it
can be approved: honest claims, an easy way to opt out, no tracking links in a first email, a sourced personal detail.

## A record that can't be quietly edited
Every approval, refusal and action is a row in a hash-chained SQLite log (`.genesis/genesis.db`). Changing
or deleting an earlier row breaks the chain, and `/genesis:status` says so.

## Where your data lives
In the project folder you run Genesis from:
- `.genesis/`: the log, and the pages staged for publishing
- `company/`: your ventures, drafts, published pages and outreach records
- `.env`: your keys

The plugin itself (code, agents, trust levels) lives in Claude Code's plugin folder and holds none of your data.

Genesis has no server of its own. Agents run through your Claude Code, and email goes through the Gmail connector you
connect in Claude. If your project is a git repository, add `.genesis/`, `company/` and `.env` to its `.gitignore`.

## Stopping everything
- Stop or close the Claude Code chats that are running Genesis. Nothing runs in the background.
- To remove it: `/plugin uninstall genesis@genesis`. Your project's `.genesis/` and `company/` stay until you delete them.

## Known limits
- **Not OS isolation.** The agents, the hooks and the action server run as your own user. The guard stops the business
  agents from running commands or writing outside their folder, but Atlas runs in your main chat with your own
  permissions, so the log and the trust levels are tamper-evident, not tamper-proof.
- **The agents follow instructions, so mistakes are possible.** The gates catch actions, not every bad draft. Read
  what you approve.
- **The permission mode matters.** Gated steps ask through Claude Code's permission prompt, so they ask only as
  reliably as the chat's permission mode lets them. Prohibited tools and the decision gate are refused in every mode.
