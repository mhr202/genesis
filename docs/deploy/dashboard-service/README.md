# Genesis dashboard as an isolated OS service (Phase 4.9s / S1, Option A)

This directory is the founder-run, one-time setup that closes **T1a** — an agent running as the founder's
uid being able to read the dashboard's credential. It is the architecture ADR-002 named ("a separate OS user
or daemon") and deferred; the founder approved it in Phase 4.9s.

## Why a file permission was never enough

Before this, the dashboard token lived at `.genesis/dashboard.token`, mode 0600, owned by uid 501 — the same
uid that runs the founder's session, every Bash-capable subagent, and the headless sprint. **File permissions
are not a boundary between two things running as the same user.** A process at uid 501 can read any file uid
501 owns, attach a debugger to any uid-501 process, and open the Node inspector of any uid-501 process to read
its memory. Step 1 of this milestone reproduced that. No deny rule, hidden path, or in-memory trick changes
it, because the attacker and the victim are the same OS principal.

The only durable fix is a **second OS principal**. The dashboard runs as a dedicated service user; the token
is owned by that user, mode 0600, in a directory that user owns 0700. The agent uid is a different user and is
not in that user's group, so the kernel refuses the read. That is the boundary — enforced by the OS, not by
Genesis code.

## The model

```
  agent uid 501 (founder, subagents, sprints)        service uid _genesisdash
  ┌───────────────────────────────────┐              ┌────────────────────────────────┐
  │ writes the append-only store  ─────┼── group ────▶│ reads the store (Mission Control)│
  │ CANNOT read the token  ✗           │  _genesisstore│ owns the token  ✓ (0700 dir)    │
  └───────────────────────────────────┘              └────────────────────────────────┘
```

- **Store** (`.genesis/`): written by the agent uid, read by the service user through the shared group
  `_genesisstore`. Custody of the store did not change — it is still the agent's, append-only and hash-chained.
- **Token** (`/usr/local/var/genesis-dashboard/dashboard.token`): owned by `_genesisdash`, unreadable by the
  agent uid. This is what moved.
- **Network**: the service binds loopback only; the S2 Host/Origin boundary is on by default. No TLS here, so
  do not widen the bind without a TLS proxy in front.

## Deployment prerequisite: the service user must be able to reach the project

**Read this before installing.** The dedicated user `_genesisdash` is a *different* OS principal from the
founder. It can only run `dashboard/server.js` and open the store if it can **traverse every directory on the
path to them**. A project that lives under the founder's private home usually fails this, and the failure is
silent: the daemon is installed and loaded but never starts, because it cannot `exec` a program it cannot reach.

On a default macOS account the home is `drwxr-x---` (`0750`, group `staff`) and `~/Desktop` is `drwx------`
(`0700`, owner only). A service user that is not in `staff` cannot even enter the home, and *nobody* but the
owner can enter `~/Desktop`. So a checkout at `~/Desktop/Projects/Genisis` is unreachable by `_genesisdash`:

| Path component | Typical mode / owner | `_genesisdash` can traverse? |
|---|---|---|
| `/Users` | `drwxr-xr-x root:admin` | yes |
| `/Users/<you>` | `drwxr-x--- <you>:staff` | **no** (not in `staff`) |
| `/Users/<you>/Desktop` | `drwx------ <you>:staff` | **no** (owner only) |
| `…/Genisis/dashboard/server.js` | `-rw-r--r--` | unreachable (blocked above) |

### Do NOT fix this by opening your home

Making the home or Desktop broadly traversable (`chmod o+x ~`, or adding `_genesisdash` to `staff`) defeats the
point: it widens access to *everything* under your private home for the sake of one service, and on macOS the
Desktop is TCC-protected by design. The isolation you are installing is supposed to *reduce* what a second
principal can reach, not force your home open. This is not an acceptable workaround.

### The sound fix: deploy the project outside the private home

Put the project (program, store, and served dir) somewhere the service user can traverse but other users still
cannot. The reference deployment on this host is:

```
/usr/local/genesis        owned <you>:_genesisstore, top dir 0750
```

`0750` with group `_genesisstore` lets `_genesisdash` (a member of that group) traverse, while other users
cannot. `rsync -a --exclude .git` the checkout there, then install with that location:

```bash
sudo GENESIS_PROJECT_DIR=/usr/local/genesis \
     PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
     ./setup-dashboard-service.sh install
```

`/usr/local/genesis` is the **reference** location proven on this host — it is **not** the only secure choice.
`/opt/genesis`, or any path whose every component is traversable by the service user and not writable by other
users, works equally well. The requirement is the traversal + ownership property above, not the specific path.

Two details that bit us on the first install, folded in above:
- **`node` must also be reachable.** The daemon runs a bare `node`; point `PATH` at a system-wide node the
  service user can traverse (`/opt/homebrew/bin/node`, v26.10.0 here, which runs `node:sqlite` unflagged). A
  node under `~/.nvm/...` is inside the `0750` home and is unreachable.
- **Keep `/usr/sbin:/sbin` on `PATH`.** The installer calls `chown`, which lives in `/usr/sbin` on macOS; a
  too-narrow forced `PATH` makes the install die on `chown: command not found` partway through.

## One-time setup (the founder runs this; the agent cannot — it needs sudo)

```bash
cd docs/deploy/dashboard-service
chmod +x setup-dashboard-service.sh verify-isolation.sh
sudo ./setup-dashboard-service.sh install          # or the GENESIS_PROJECT_DIR form above
```

The script is idempotent — safe to re-run. It creates the service user/group and the shared store group, makes
the token and log directories, sets the store group perms (setgid), installs the LaunchDaemon, and loads it.

Get the Mission Control URL (the token is in it) once, as the service user:

```bash
sudo -u _genesisdash cat /usr/local/var/log/genesis-dashboard/dashboard.out.log
```

Open that `http://127.0.0.1:4747/auth?t=…` URL in your browser. `/auth` swaps the token for an HttpOnly,
SameSite=Strict cookie and drops it from the address bar, so you only need the URL once.

## Verify the boundary actually holds (run as yourself, NOT sudo)

```bash
./verify-isolation.sh
```

This stands in the agent's shoes: it is your uid (= the agent's uid) attempting the exact `open()` the agent
would. It must be refused by the kernel. Exit 0 means the boundary holds; exit 1 means it does not and is a
blocker. This is evidence by execution, not by asserting a rule exists.

The script classifies the credential by an **actual open()**, not by reading its mode (your uid cannot stat
inside the `0700` dir anyway), and it distinguishes four outcomes so a protected parent directory is never
mistaken for a missing token: *readable* (boundary fails), *missing* (`ENOENT`, parent traversable — not
installed yet), *parent-protected* (`EACCES` at the dir), *file-protected* (`EACCES` at the file). Run its
offline regression — no install or sudo needed — with:

```bash
./verify-isolation.sh --self-test     # pins the EACCES-vs-ENOENT distinction
```

### Confirm the service runs the executable and credential dir you expect

The running daemon should be the system node, the relocated `server.js`, and the isolated token dir — not a
stray copy under your home and not the store dir. Check:

```bash
# 1. identity + executable + script path of the live process
ps -axo pid,uid,user,command | grep '[d]ashboard/server.js'
#    expect: uid 448 _genesisdash, /opt/homebrew/bin/node /usr/local/genesis/dashboard/server.js

# 2. the credential dir the daemon is configured to use (plist is world-readable, root:wheel 0644)
plutil -extract EnvironmentVariables xml1 -o - /Library/LaunchDaemons/com.genesis.dashboard.plist \
  | grep -A1 GENESIS_TOKEN_DIR
#    expect: /usr/local/var/genesis-dashboard  — distinct from GENESIS_STATE_DIR (the store)
```

A token in `GENESIS_TOKEN_DIR` that authenticates while a copy in `.genesis/dashboard.token` is rejected (401)
confirms the service reads the isolated dir, not the store dir.

## The one operational requirement: umask on the store writer

The store is SQLite in WAL mode. A reader on another uid needs group read/write on the `-wal` and `-shm`
sidecar files, and SQLite creates those with the writer's umask. The store directory is setgid so new files
inherit the `_genesisstore` group, but the **writer must run with `umask 002`** so those files are
group-writable. The repo's start scripts set this. If you launch the MCP server or a sprint by hand, prefix it
with `umask 002`, or the service will fail to open the store until you re-run the setup script to fix perms.

If you would rather not grant the reader group-write on the store, the alternative is to checkpoint and run the
reader against a periodically exported read-only copy — more moving parts, and not what this setup does.

## Startup modes (`GENESIS_DASHBOARD_MODE`) — fail-closed credential custody

As of the Phase 4.9s fallback hardening the server chooses its credential directory through an explicit startup
mode. **The default is the safe one**, so an accidental launch fails closed rather than silently minting an
agent-readable token.

- **`service` (default)** — the production/service posture, used by this LaunchDaemon. The server **refuses to
  start** unless every custody check passes, and it runs them *before* it mints, reads, or rotates any token:
  1. `GENESIS_TOKEN_DIR` is set (no silent fall back to the store dir);
  2. that directory exists (a missing dir refuses — the service never creates it) and is a directory;
  3. it is owned by the service's own uid;
  4. it is mode `0700` (no group or other access);
  5. the **agent execution identity** — `GENESIS_AGENT_UID` if set, else the owner of `GENESIS_STATE_DIR` —
     differs from the service uid. Same-uid custody is refused: `0700` is not OS isolation when the dashboard
     and the agent run as the same user.

  Any failure prints a single clear, non-sensitive line (never the token) and exits. This daemon's plist sets
  `GENESIS_DASHBOARD_MODE=service`, `GENESIS_TOKEN_DIR=/usr/local/var/genesis-dashboard` (owned `0700` by uid
  448), and `GENESIS_AGENT_UID=<founder uid>` — so all five checks pass and the service starts. Because
  `service` is also the *default*, an older install whose plist predates these keys still runs in service mode.

- **`development`** — an **explicit** opt-in for a single-uid local run (`npm run dashboard` sets it). It
  preserves the historical `GENESIS_TOKEN_DIR || <store dir>` behaviour so local dev and the tests work
  unchanged, and it prints a loud stderr warning on every start: the credential has **no OS isolation** because
  the dashboard and local agents run as the same uid, so any process at that uid can read it. This is a
  development posture, not a boundary. Never use it for a shared or production deployment.

Secure custody is never *inferred* from `GENESIS_TOKEN_DIR` being set: the mode is explicit and the default is
fail-closed.

## Failure and recovery

- **Misconfigured identity / unreadable store** → the service fails to start. It never falls back to serving
  unauthenticated. `launchctl print system/com.genesis.dashboard` and the error log show why. KeepAlive will
  restart it; a persistent restart is a visible (closed) failure, not an open door.
- **Rotate the token** → `sudo launchctl kill SIGHUP system/com.genesis.dashboard`. The dashboard re-mints the
  token, the previous cookie stops validating immediately, and the new URL is printed to the log. (SIGHUP
  rotation works the same way when you run the server directly, without the service.)
- **Token dir unwritable** → the server keeps the token in memory only (never serves unauthenticated), the
  same fallback as before, now under the isolated uid.

## Uninstall (reversible)

```bash
sudo ./setup-dashboard-service.sh uninstall
```

Unloads the daemon, removes the token/log directories and the service identity. It does **not** delete the
store. The store directory's group may still be `_genesisstore`; reset it with `chgrp -R` if you want.

## Residual risks (stated honestly)

- A **root** (uid 0) actor reads anything, including this token. Out of scope; no user-space design changes it.
- This closes the agent-uid read of the **dashboard token**. It does not, by itself, isolate the agent from
  everything else the founder uid owns — that is the symmetric "run agents as a lower-privileged uid" option
  (Option C), a larger change not taken here.
- Acceptance criterion 5 (credential custody) is MET **only on a machine where the founder has run this setup
  and `verify-isolation.sh` exits 0.** A single-uid run provides no OS credential isolation and must be run in
  the explicit **development** startup mode (see "Startup modes" above), which keeps the token in the store dir
  for compatibility and prints a loud warning that this is a single-uid posture, not a boundary — the mandate
  forbids calling that isolation, and service mode refuses such a configuration outright.
- **Mixed-config foot-gun — now closed in code.** Previously, hand-running `node dashboard/server.js` as uid
  501 with `GENESIS_TOKEN_DIR` unset minted a fresh **live** token straight into the agent-readable `.genesis`,
  reintroducing the exposure this setup removes. As of the Phase 4.9s fallback hardening the server defaults to
  the fail-closed **service** startup mode (see "Startup modes" above): a launch with no valid, OS-isolated
  `GENESIS_TOKEN_DIR` now **refuses to start** rather than minting into `.genesis`, so this is no longer "one
  unset env var away." Operational discipline (always launch through the daemon) is still the recommendation,
  but the silent-reintroduction path itself is gone. The hardening is implemented and tested; per the mandate,
  Criterion 5 remains MET-WITH-LIMITATION until it clears an independent review (see the operational-verification
  evidence, `credential-fallback-analysis.md` → "Adopted design").
