# Test run from scratch

About 20 minutes. Two ideas in two chats, both visible on the toon board.

## 1. Clean start
```bash
npm install
npm test
npm run reset
```
- `npm test` should report 0 failures.
- `npm run reset` archives `.genesis/` and `company/` into `runs/<timestamp>/` (hash-checked), then creates an empty
  store and an empty `company/ventures/`.
- `company/outreach/` (the real emails already sent) is kept. Pass `--drop-outreach` to archive it too.
- Close or restart any open Genesis chats first. Reset warns if it sees one.

## 2. Open the board
```bash
GENESIS_PORT=4799 npm run dashboard
```
Open the `/auth` link it prints. It takes you to the toon board at `http://127.0.0.1:4799/toon`. This is now the only
page; `/` serves it too. Port 4747 is taken by the older dashboard service installed under `/usr/local/genesis`, which
still serves the pre-tenancy pages until it is reinstalled.

## 3. Two chats, two ideas
- **Chat A:** `/genesis a paid weekly newsletter for solo accountants`
- **Chat B** (a new chat in this project): `/genesis a booking app for dog walkers`

Each chat calls `begin_sprint` and is bound to its own venture:
- **Files:** everything that venture writes goes in `company/ventures/<sprint id>/`.
- **Events:** its events carry its own sprint id, even while the other chat is working.
- **Guard:** a chat's agents cannot write into the other venture's folder.

## 4. What to check on the board
| Panel | Expect |
|---|---|
| Venture picker (top right) | Both ventures, each with "1 chat". Switching reloads the board for that venture only. |
| Funny Pages | Only the chosen venture's feed, research, decisions and gates. |
| Cash & Decisions | Money, the stoplight and the clue board for this venture only. |
| Hold-ups! | Gates waiting on you in this venture. Answer them in that venture's chat. |
| The Desk | This venture's files only. Click one to read it. |
| The Shop Window | Landing pages staged by `deploy_site`. **Publish** puts one live at `/site/<sprint id>/`. |
| Post Office | Real-email scoreboard, once that venture records sends in `<venture>/outreach/`. |
| Back Office | Helpers that any chat sent off to work, labelled by chat. |
| Telephone | Try `ventures`, `status`, `money`, `decision`. |

## 5. Continue a venture in a new chat
In the new chat, ask Atlas to `list_ventures`, then `use_venture` with the sprint id. Starting a venture with the same
name in another chat creates a separate venture (`…-2`) unless `resume: true` is passed.

## Build mode (the default for a new venture)
`/genesis <idea>` now builds and sells instead of handing you experiments. At the start Atlas asks two things in one
dialog: the **run mode** (simulated, test or live, each saying what is ready) and the **spending cap** ($150 by default).
After that you only approve in batches:

| You approve | What it does |
|---|---|
| `deploy_site` | stages the landing page; then **Publish here** or **Publish online** in the board's Shop Window |
| `send_email_batch` | one approval for up to 50 reviewed emails (simulated in simulated/test; in live, Atlas sends exactly that batch through Gmail) |
| `configure_venture` | raise the spending cap, set the Stripe payment link, switch build/validate |
| `record_payment` | confirm a real payment that arrived through your payment link |

A low score or "validate cheaply" changes the offer, not the plan: the agents build the most sellable version and test
demand with a deposit or pay button. Only a REJECT stops a venture, and then Atlas starts one reshaped venture on its own.

**One-time setup for live:** a Stripe Payment Link (created in your Stripe dashboard, not a key), a postal address,
DKIM and DMARC (`company/outreach/SENDER-SETUP.md`), Gmail connected in Claude, and for public pages a Netlify token
in `.env` as `NETLIFY_AUTH_TOKEN`. Keys and tokens never go in the chat.

## What is not covered
- **Gates:** `deploy_site`, `send_email` and `charge_customer` stay simulated or test-mode, and gated. Nothing real is
  sent or charged in a test run.
- **Store:** all ventures share one store and one dashboard token. Tenancy separates ventures; it is not a security
  boundary between people. Anyone with the token sees every venture.
