# Operator worker — protected production deployment (Phase 6.1)

**Status:** prepared, dry-run checked, **not installed**. Installing requires `sudo`. The agent never runs these
scripts and was never given founder credentials.

## Why not a per-user LaunchAgent (the Phase 6 draft)
That draft ran the worker as the founder's login user, uid 501, which is also the agent's identity. At that uid the
agent could have read the Gmail refresh token and sent mail directly, bypassing STOP, revocation and every limit. It
could also have rewritten `operator.db` to reset send counters. The worker therefore runs as its own service user,
and everything that carries authority lives where uid 501 is refused by the kernel.

## Identities and ownership after install

| Path | Owner / mode | Why |
|---|---|---|
| `/usr/local/genesis/{mcp,scripts,dashboard}` | root:wheel 644 | worker code cannot be replaced |
| `/usr/local/genesis/runtime/node` | root:wheel 755 | official nodejs.org build, checksum-verified at install; self-contained (system libraries only) |
| `/usr/local/genesis/config/founder-authority.pub.pem` | root:wheel 644 | the verification key cannot be swapped |
| `/usr/local/genesis/config/installed-commit` | root:wheel 644 | the git commit the code came from |
| `/usr/local/genesis/bin/genesis-{op,authorize,gmail-connect}` | root:wheel 755 | the only supported entry points; scrubbed environment |
| `/var/db/genesis-operator/state` | _genesisop 0700 | `operator.db`, `operator.STOP`, `worker.lock` |
| `/var/db/genesis-operator/secrets` | _genesisop 0700 | `gmail-oauth.json` (0600) |
| `/var/db/genesis-operator/public` | _genesisop 0755 | `operator-snapshot.json`, read by the dashboard |
| `/var/log/genesis-operator` | _genesisop 0755 | durable JSON-lines logs, rotated by newsyslog |
| `/Library/LaunchDaemons/com.genesis.operator.plist` | root:wheel 644 | starts at boot without a login, restarts on exit, one instance |

- The worker runs as `_genesisop`. It is not in `_genesisstore`, and it never opens the agent-writable event store.
- The dashboard (`_genesisdash`) reads only the published snapshot.
- Both daemons execute the root-owned runtime. That closes a gap left by Phase 4.9s: the dashboard used to run `/opt/homebrew/bin/node`, which uid 501 owns.

## Scripts
- **`50-operator-install.sh install`** is the founder's install. It defaults to `DRY_RUN=1`.
  - It installs code **only from a git commit** (`REF`), refusing a commit that lacks the operator files.
  - It registers the E1 experiment, which then waits for a signed authorization.
- **`50-operator-install.sh pin-key`** installs the founder's public key, root-owned, and prints its key id.
- **`51-verify-operator.sh`** is run as yourself, without sudo. It *tries* every forbidden action as uid 501 and requires a permission error each time. It also checks:
  - one running worker, as `_genesisop`, on the root-owned runtime
  - a fresh snapshot, logs, and log rotation
  - installed code identical to the recorded commit
- **`51-verify-operator.sh --crash-test`** kills the worker and requires launchd to restart it within 90 s.
- **`51-verify-operator.sh --after-reboot`** requires the worker to have started automatically after the last boot.

## Day-to-day (founder)
```
sudo /usr/local/genesis/bin/genesis-op status          # what it is doing, what waits on you
sudo /usr/local/genesis/bin/genesis-op drafts          # reply drafts (never sent by the worker)
sudo /usr/local/genesis/bin/genesis-op stop            # halt every external action now
sudo /usr/local/genesis/bin/genesis-op revoke <auth-id>
tail -f /var/log/genesis-operator/operator.log
```
