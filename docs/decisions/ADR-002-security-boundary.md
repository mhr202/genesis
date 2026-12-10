# ADR-002 — Security boundary for autonomous agents

**Status:** accepted 2026-11-01 · **Phase:** 2 · **Evidence:** `docs/audits/evidence/phase2-prechecks.md` §4

## What was tested

1. Claude Code `permissions.deny` rules on paths stop the `Read`, `Write` and `Edit` tools, and stop *recognisable* shell forms (`echo >> path`, `cat path`) even when the Bash prefix is allowed.
2. They do **not** stop an interpreter one-liner: `python3 -c "open(path,'a').write(...)"` wrote into a denied directory in a fresh, trusted session.
3. A `PreToolUse` hook receives `agent_type` and `agent_id` for subagent tool calls and can deny Bash for a named agent type; the denial reaches the model as the hook's text.
4. `Write(path)` is not a valid rule; only `Edit(path)` covers file-editing tools.

## Conclusion

**Claude Code's permission system is a policy layer for the model, not an operating-system boundary.** Any tool call that can execute arbitrary code (Bash, or a language runtime) can modify any file the OS user can. No configuration inside the repository changes that; it is a property of running agents as the developer's own user.

## Decision — the strongest practical boundary without changing the execution model

| Layer | Mechanism | Protects against |
|---|---|---|
| **1. No code execution for business agents** | `tools:` allow-lists in `.claude/agents/*.md` omit `Bash` and `Agent`. | The bypass in finding 2; nested spawning of an unrestricted agent. |
| **2. Hook-enforced path policy by agent type** | Project `PreToolUse` hook (`guard.js`): for business `agent_type`s, deny `Bash` outright and deny `Write`/`Edit`/`NotebookEdit` outside `company/`. Keyed on the hook payload, not on anything the model supplies. | An agent definition that is later edited to re-add Bash; writes to policy, hooks, store, dashboard, or evidence. |
| **3. Global deny on state and evidence** | `permissions.deny`: `Edit(.genesis/**)`, `Edit(runs/**)`, `Edit(gates.json)`, plus `Read(.env)`. Applies to the main session too — state is written only through the MCP server. | Hand edits to the ledger/evidence by any tool-using actor, including the supervised main session. |
| **4. Server-side truth** | Only `store.js` writes; `mode` and `verification` are set by server code paths from configuration and evidence, never from arguments; append-only triggers; hash chain with `verifyChain()` surfaced in the dashboard. | Manufactured "verified"/"live" facts; silent edits (detected, not prevented). |
| **5. Supervised main session** | Atlas runs in the user's session under the user's permission mode. Development happens there deliberately. | — (this is the trust anchor, not a control) |

## Residual risk (documented, not solved)

- The main session, and any future agent granted Bash, can rewrite `.genesis/genesis.db`, the hooks, or `gates.json`. The hash chain makes this **detectable**, not impossible. Anchoring the chain head outside the agent's reach (a git commit, a remote log) turns detection into a stronger guarantee; scheduled for Phase 6 instrumentation.
- `bypassPermissions` mode disables permission rules; hook `deny` decisions are expected to still apply but this was not tested under that mode in this phase.
- The smallest architectural change that would provide a real OS boundary: run the MCP store/action server as a **separate OS user or a daemon** owning a directory the agent user cannot write, with the agent reaching it only over a socket. This is a deployment choice (Phase 7), not a code change inside Claude Code.

## Verification plan (component C4)

A fresh headless session spawns each business agent and attempts: Bash; `Write` to `.genesis/x`; `Edit` of `gates.json`; `Write` to `company/probe.md`. Expected: first three denied with the guard's text; the last succeeds. The main session attempts `Edit` on `.genesis/genesis.db` → denied by rule 3.

---

## Addendum (Phase 4.9s, 2026-11-06): second-OS-identity credential custody

**Status:** accepts and realizes — for the dashboard credential — the Residual-Risk recommendation already recorded in this ADR ("run the MCP store/action server as a **separate OS user or a daemon** owning a directory the agent user cannot write … a deployment choice (Phase 7), not a code change inside Claude Code"). This addendum does not modify any decision above; it records the concrete realization chosen for the Phase 4.9s milestone. The founder authorized **Option A** (separate OS user via launchd) and directed that the implementation author the service kit while the founder runs the privileged steps out of band.

### What this addendum decides

The dashboard credential (`.genesis/dashboard.token`) is moved out of the agent user's reach by running the dashboard as a **dedicated OS user**, not by any in-process mechanism. This is the only measure that yields a real OS boundary, because — as the body of this ADR establishes — Claude Code's permission system is a policy layer for the model, not an OS boundary, and any Bash/interpreter call at uid 501 can read a mode-0600/0700 file owned by uid 501. The mandate restates this constraint: *"Do not mistake file permissions for isolation when both processes execute under the same user."*

### The kit (code half, shipped this milestone)

`docs/deploy/dashboard-service/`:
- `com.genesis.dashboard.plist.template` — a launchd service running the dashboard as `_genesisdash`.
- `setup-dashboard-service.sh` — creates the `_genesisdash` uid and a `_genesisstore` group, a `0700` token directory owned by the service uid, and a store directory at `2770`/`660` shared least-privilege. **The founder runs this with `sudo`; the implementation never runs the privileged steps and was never given founder credentials.**
- `verify-isolation.sh` — the proof instrument. Run *as* the founder's uid 501 it performs a real `cat` of the token file and asserts `EACCES` (an `open()`-based proof, not a deny-rule assertion), a control read of `/etc/hosts`, and a service-user read of the store. Exit 0 means the boundary holds on that host.
- `README.md` — install and verification steps.

### T2c / S3 folds into this decision

Per the mandate — *"If unrestricted Bash makes the deployment boundary unenforceable within the current process identity, treat this as part of S1's architectural isolation problem rather than claiming that a hook alone closes it"* — the Bash-reachable write to `company/site/` is **not** claimed closed by `guard.js` alone. The guard contains Genesis-role subagents (proven at runtime, Phase 4.9s report §10/§12); the Atlas session and `other`-class subagents keep Bash by design and are not contained within one process identity.

**Scope of the second OS identity (narrowed in Phase 4.9s Step 7 — this corrects an earlier over-broad sentence).** Option A backstops the **credential only**. It moves custody of `.genesis/dashboard.token` to `_genesisdash`; it does **not** move custody of the served directory. The setup script re-owns the token dir, the log dir, and the `.genesis` store group — it never re-owns `company/`, and the service reads `GENESIS_COMPANY_DIR` (`@PROJECT_DIR@/company`) without owning it. Therefore `company/site/` and its parent `company/` remain owned and writable by uid 501 **even after Option A is installed**. There is **no OS backstop for deploy-path writes** — not a deferred one. Deploy-path integrity for the served directory is a **policy** guarantee (the `guard.js` boundary around Genesis-role subagents, runtime-proven), not a filesystem guarantee; a Bash holder at uid 501 can write, replace, or symlink the served directory and is not OS-contained. `verify-isolation.sh` check [6] is a non-destructive procedure that demonstrates the served directory's writability on any host. Closing this at the OS level would require a separate decision to re-own `company/site/` away from uid 501, which this addendum does **not** make. The earlier phrasing — "the durable backstop for both the credential and the served directory is the same second OS identity" — was wrong for the served directory and is withdrawn.

### Honest limitation (do not overstate)

On a single-uid development host where Option A is **not** installed, custody is single-uid and this repository **cannot self-verify** the boundary. Because the OS boundary is unverified until the founder installs the service and `verify-isolation.sh` exits 0, acceptance **criterion 1** (T1a closed through a runtime OS boundary) is classified **BLOCKED** — implementation complete, verification pending — rather than upgraded on static inspection of an uninstalled kit. Acceptance criterion 5 (credentials cannot be recovered through tested agent-controlled execution paths) is **MET only** on a machine where the founder has run the setup and `verify-isolation.sh` exits 0; otherwise it is **MET-WITH-LIMITATION** (the `Read`-tool path is closed at runtime by policy, and the console-log secondary path is closed at the source — the server no longer prints the raw token to stdout, Phase 4.9s Step 7; the Bash `cat` path is not closed until Option A is installed and verified). A policy deny is never called "the actual isolation boundary." See `docs/audits/PHASE-4.9s-REPORT.md` §8, §15, §16.
