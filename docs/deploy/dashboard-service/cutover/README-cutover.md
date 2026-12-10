# Phase 4.9s — publication-boundary cutover (for founder review)

**Status:** PREPARED by the agent, NOT executed. The cutover is a gated privileged operation; you run it with
`sudo` after reviewing it. The agent will run the §10 verification *after* you cut over and classify the
results REAL-RUNTIME.

**Scripts in this directory**
- [`40-publication-boundary-cutover.sh`](40-publication-boundary-cutover.sh) — the cutover (idempotent; supports `DRY_RUN=1`).
- [`41-publication-boundary-rollback.sh`](41-publication-boundary-rollback.sh) — full rollback to the pre-cutover state.

---

## Why this exists (one paragraph)

The approved mechanism is already built and tested against a fixture (942/942): `deploy_site` only **stages**
to a content-addressed file the agent can write but the daemon does not serve, and the one writer of the
served directory is the token-authenticated `POST /promote` on the dashboard, bound to the exact SHA-256 the
founder approves. But in the *live* install tree today the entire `/usr/local/genesis` — including
`dashboard/server.js`, `mcp/*`, `node_modules`, `gates.json`, and `company/site` — is owned and writable by
the agent uid (501). So the boundary is still only a policy promise. This cutover makes it an OS fact.

## What it changes (before → after)

| Path | Before (today) | After cutover | Why |
|---|---|---|---|
| `/usr/local/genesis` (top) | `<you>:_genesisstore` 0750 | `root:wheel` 0755 | agent can't write the TCB; both uids still traverse |
| `dashboard/`, `mcp/`, `node_modules/`, `scripts/`, `registry/`, `test/`, `gates.json`, `package*.json`, `.mcp.json` | `<you>` writable | `root` owned, agent read-only | agent can't rewrite the server it would subvert, its deps, or the gate policy |
| `.genesis/` (event store) | `<you>:_genesisstore` 2770 | **unchanged** (`<you>:_genesisstore` 2770) | store stays agent-owned; daemon only READS it via the group; a store event never authorizes publication |
| `.genesis/pending-site/` (staging) | (created ad hoc by `deploy_site`) | `<you>:_genesisstore` 2770 | agent (501) writes staged artifacts; daemon (448) reads them via the group to re-hash |
| `company/` | `<you>:_genesisstore` 0755 | `root:_genesisstore` 3770 (`drwxrws--T`) | DECISION 2 — closes the directory-swap vector while still letting the agent write `plan.md`, `pricing.md`, `faq.md`, `outbox/` |
| `company/site/` (served) | `<you>:_genesisstore` 0755 | `_genesisdash:_genesisstore` 2755 | only the daemon (448) can write the served page; agent can't write, rename, or replace it |
| LaunchDaemon plist | no `MODE`/`AGENT_UID`/`STAGE_DIR` (derived) | adds `GENESIS_SITE_STAGE_DIR`, `GENESIS_DASHBOARD_MODE=service`, `GENESIS_AGENT_UID=501` | DECISION 1 — fail-closed posture explicit, not inferred |

It also (Step 2) copies the reviewed `dashboard/` and `mcp/` from the repo into the install tree, backing up
what it replaces first (Step 1), because the live daemon is still running the **pre-`/promote`** code.

## Two choices beyond the literal one-line spec — please confirm

**DECISION 1 — make the plist posture explicit.** `WRITE_PLIST=1` (default) rewrites the plist so
`GENESIS_DASHBOARD_MODE=service`, `GENESIS_AGENT_UID=501`, and `GENESIS_SITE_STAGE_DIR` are stated, not
derived. Safer and auditable; set `WRITE_PLIST=0` to leave the plist untouched and rely on the server's
defaults (which currently also produce the correct posture, because `.genesis` is 501-owned).

**DECISION 2 — own `company/` as `root:_genesisstore 3770`.** The approved line said only
"`company/site` → `_genesisdash`." That alone is **not enough**: because `company/` would stay agent-owned,
the agent uid could `rm`/rename `company/site` and recreate a writable one the daemon would serve — the
boundary would not hold. Setting `company/` to `root:_genesisstore` with setgid+sticky (`drwxrws--T`) lets
group members (both 501 and 448) keep creating their *own* files, but the sticky bit stops 501 from removing
or renaming the 448-owned `site` dir. Set `HARDEN_COMPANY_DIR=0` to apply only the literal spec and leave the
swap vector as a documented limitation instead. **This requires no code change.** Recommended: keep it on.

## Residual limitations (honest classification: MET-WITH-LIMITATION)

- **Shared uid / founder has sudo.** The founder-human and the agent share uid 501, and the founder has admin.
  The boundary distinguishes a 501 actor that can reach root from one that cannot — a substantial improvement
  over today (where a bypassed `guard.js` is the only barrier), but not an absolute air-gap. Anyone who is
  already root can of course publish.
- **C5/F1 cross-check kept as a documented limitation (your 2026-11-06 decision).** The server derives the
  agent identity it isolates from and does not cross-validate `GENESIS_AGENT_UID` against the store owner; the
  real boundary is the server's same-uid refusal (`procUid != agentUid`). `AGENT_UID` spoofing remains an
  out-of-threat-model limitation, by decision, with no code change. Setting `GENESIS_AGENT_UID=501` explicitly
  in the plist (DECISION 1) pins the intended value but does not change this classification.
- **`HARDEN_COMPANY_DIR=0` leaves the directory-swap vector open** (documented), if you choose that variant.

## Verification (§10) — the agent runs this AFTER you cut over, as evidence

As the founder (not root), the agent will confirm and record REAL-RUNTIME:
1. The agent uid **cannot** write `company/site/index.html` directly (EACCES).
2. The agent uid **cannot** delete or rename `company/site` (sticky + root-owned parent).
3. A full stage → promote (with the token) publishes exactly the approved digest's bytes, served at `/site/`.
4. The agent uid **can** still write `.genesis` and `company/` working files (nothing legitimate broke).
5. The store is untouched by a promote (read-only dashboard connection; chain head unchanged).

## Rollback

`sudo ./41-publication-boundary-rollback.sh` restores the replaced code from the backup and returns the whole
tree to agent-uid ownership with the pre-cutover modes, then reloads the daemon from the backed-up plist.
Neither script ever deletes store or company content.

## Note on the deployed code

Step 2 deploys the repo **working tree** (`dashboard/`, `mcp/`), which currently carries the hardened changes
*uncommitted* (`86dfd5c` + the stage-only `deploy_site`, the `/promote` route, and the tests). The final git
commit is a separate approval gate (your call), to be taken after acceptance.

---

## Promote-time content review (REQUIRED operational control)

The digest a `deploy_site` run *advertises* travels through the event store, which the agent (uid 501) owns and
can forge. So **do not promote a digest read from the feed or dashboard record.** Before promoting, review the
actual staged bytes — they are exactly what will be served (the promoter re-hashes them):

```bash
# 1. See what is staged (filenames ARE their sha256):
ls -l /usr/local/genesis/.genesis/pending-site/

# 2. Review the content you intend to publish (open or render it):
open /usr/local/genesis/.genesis/pending-site/<digest>.html   # or: less / a browser

# 3. Only after confirming the content, promote that digest with the token:
TOKEN=$(sudo cat /usr/local/var/genesis-dashboard/dashboard.token)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data "{\"digest\":\"<digest>\"}" http://127.0.0.1:4747/promote; echo
unset TOKEN

# 4. Confirm the live bytes equal what you approved:
curl -s http://127.0.0.1:4747/site/ | shasum -a 256   # must equal <digest>
```

This grounds your approval in the content, not in an agent-forgeable advertisement. See
`docs/audits/PHASE-4.9s-FINAL-SECURITY-ACCEPTANCE.md` §5a. An optional dashboard preview route (§5b) could do
step 2 from the trusted uid-448 side; it is a code change and remains your call.
