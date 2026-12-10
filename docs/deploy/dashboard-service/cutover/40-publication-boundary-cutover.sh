#!/bin/bash
#
# 40-publication-boundary-cutover.sh — Phase 4.9s closure: make the publication boundary real at the OS level.
#
# ============================================================================================================
#   THIS SCRIPT IS FOR FOUNDER REVIEW. The agent (Claude) PREPARED it and MUST NOT run it. You run it, with
#   sudo, after reading it. It performs privileged, hard-to-reverse changes (chown to root, LaunchDaemon
#   reload). A paired rollback (41-publication-boundary-rollback.sh) restores the prior state.
# ============================================================================================================
#
# WHAT PROBLEM THIS CLOSES
#   Today the whole install tree /usr/local/genesis is owned and writable by the agent uid (your login user):
#   not just the served landing page (company/site) but dashboard/server.js, mcp/*, node_modules, gates.json.
#   The only thing stopping the agent from publishing arbitrary bytes — or rewriting the dashboard's own code —
#   is a policy hook (guard.js), and the Phase 4.9s threat model assumes that hook is bypassed. So "the agent
#   cannot publish without the founder" is, right now, a policy promise, not an OS fact.
#
#   This cutover moves it from policy to kernel enforcement, matching the founder-approved architecture
#   (Option 3 + scoped re-ownership). After it runs:
#     - The dashboard CODE and the install top directory are owned by root. The agent uid cannot modify the
#       server it would have to subvert, nor gates.json, nor node_modules (TCB integrity).
#     - The SERVED directory company/site is owned by the dashboard's own uid (_genesisdash, 448). The agent
#       uid cannot write it, and — because its parent company/ becomes root-owned with the sticky bit — the
#       agent uid cannot rename or replace it either (this is the step that closes the "swap the whole site
#       directory" bypass; see DECISION 2 below).
#     - The event store .genesis stays owned by the agent uid (501), group-shared to _genesisstore so the
#       daemon can READ it. Custody of the store did not move; it never authorizes publication (the agent can
#       forge any row, so a store event can never be the authority — that is the whole reason /promote exists).
#     - deploy_site (agent, 501) only STAGES to .genesis/pending-site; the sole writer of company/site is the
#       token-authenticated POST /promote on the daemon (448), bound to the exact digest the founder approves.
#
# WHAT IT DELIBERATELY DOES NOT DO
#   - It does not grant the agent sudo, does not create a setuid/sudo helper, and does not add a generic
#     privileged shell command as a deployment API.
#   - It does not touch the founder login, password, or any security/system setting.
#   - It does not widen the network bind (loopback only; the S2 boundary stays on).
#   - It does not delete the store or any company content; it changes ownership/modes only, plus it copies the
#     reviewed dashboard/ and mcp/ code from the repo into the install tree (Step 2), backing up what it
#     replaces first (Step 1) so the rollback can restore it.
#
# TWO CHOICES BEYOND THE ONE-LINE APPROVED SPEC — PLEASE CONFIRM BEFORE RUNNING (details in README-cutover.md):
#   DECISION 1 (plist env): the script makes the fail-closed posture explicit in the LaunchDaemon by setting
#     GENESIS_DASHBOARD_MODE=service, GENESIS_AGENT_UID=501, and GENESIS_SITE_STAGE_DIR. The installed plist
#     today relies on the server deriving these. Explicit is safer and auditable. Toggle: WRITE_PLIST=0 to skip.
#   DECISION 2 (company/ ownership): the approved spec says "company/site -> _genesisdash". That alone leaves
#     company/ owned by 501, so 501 could delete company/site and recreate a writable one the daemon would
#     serve — the boundary would not actually hold. To close that WITHOUT breaking the agent's legitimate
#     writes to company/ (plan.md, pricing.md, faq.md, outbox/), this script sets company/ to
#     root:_genesisstore mode 3770 (drwxrws--T: setgid + sticky, group rwx). Group members (501 and 448) can
#     still create their own files; the sticky bit stops 501 from removing or renaming the 448-owned site dir.
#     Toggle: HARDEN_COMPANY_DIR=0 to apply only the literal one-line spec and leave the swap vector documented.
#
# USAGE
#   sudo ./40-publication-boundary-cutover.sh            # perform the cutover
#   sudo DRY_RUN=1 ./40-publication-boundary-cutover.sh   # print every privileged action, change nothing
#
# After it completes, run the §10 real-OS verification AS THE FOUNDER (not root); the agent will classify the
# results REAL-RUNTIME. Nothing in this script proves the boundary — it establishes it; verification proves it.

set -euo pipefail

# ---- parameters (override via env; defaults are the values discovered on this host 2026-11-06) --------------
INSTALL="${GENESIS_INSTALL_DIR:-/usr/local/genesis}"          # the live install tree the daemon runs from
REPO="${GENESIS_REPO_DIR:-$(cd "$(dirname "$0")/../../../.." && pwd)}"  # source of the reviewed, hardened code
SERVICE_USER="${GENESIS_SERVICE_USER:-_genesisdash}"          # dashboard daemon uid (448)
SERVICE_GROUP="${GENESIS_SERVICE_GROUP:-_genesisdash}"        # its primary group (450)
STORE_GROUP="${GENESIS_STORE_GROUP:-_genesisstore}"           # shared store group (449): members <you>,_genesisdash
AGENT_USER="${GENESIS_AGENT_USER:-${SUDO_USER:-$(id -un)}}"                 # the agent/founder uid that owns the store (501)
NODE_BIN="${GENESIS_NODE_BIN:-/opt/homebrew/bin/node}"
TOKEN_DIR="${GENESIS_TOKEN_DIR:-/usr/local/var/genesis-dashboard}"
LOG_DIR="${GENESIS_LOG_DIR:-/usr/local/var/log/genesis-dashboard}"
PLIST="${GENESIS_PLIST:-/Library/LaunchDaemons/com.genesis.dashboard.plist}"
LABEL="com.genesis.dashboard"
HOST="${GENESIS_HOST:-127.0.0.1}"
PORT="${GENESIS_PORT:-4747}"

STAGE_DIR="$INSTALL/.genesis/pending-site"   # shared staging: agent (501) writes, daemon (448) reads via group
SERVE_DIR="$INSTALL/company/site"            # the served dir — becomes _genesisdash-owned
STORE_DIR="$INSTALL/.genesis"
COMPANY_DIR="$INSTALL/company"

WRITE_PLIST="${WRITE_PLIST:-1}"
HARDEN_COMPANY_DIR="${HARDEN_COMPANY_DIR:-1}"
DRY_RUN="${DRY_RUN:-0}"

TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_ROOT="${GENESIS_BACKUP_ROOT:-/usr/local/var/genesis-cutover-backups}"
BACKUP="$BACKUP_ROOT/$TS"

die() { echo "error: $*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = "1" ]; then echo "    [dry-run] $*"; else eval "$*"; fi; }
note() { echo "  $*"; }

# ---- preflight ---------------------------------------------------------------------------------------------
[ "$(id -u)" -eq 0 ] || die "run with sudo: this changes ownership to root and reloads a LaunchDaemon"
[ -d "$INSTALL/dashboard" ] || die "INSTALL ($INSTALL) does not look like the Genesis install tree"
[ -d "$REPO/dashboard" ] || die "REPO ($REPO) does not look like the Genesis repo"
[ -x "$NODE_BIN" ] || die "node not found/executable at $NODE_BIN (set GENESIS_NODE_BIN)"

# Verify the REPO actually carries the hardened code we intend to deploy — refuse to 'cut over' to old code.
grep -q 'url.pathname === "/promote"' "$REPO/dashboard/server.js" \
  || die "REPO dashboard/server.js has no /promote route; this is not the hardened code. Aborting."
grep -q 'staged: true' "$REPO/mcp/actions.js" \
  || die "REPO mcp/actions.js is not the stage-only deploy_site; this is not the hardened code. Aborting."

# Verify identities exist and resolve to the uids/gids this script assumes.
svc_uid="$(id -u "$SERVICE_USER" 2>/dev/null)" || die "service user $SERVICE_USER does not exist (run setup-dashboard-service.sh install first)"
agent_uid="$(id -u "$AGENT_USER" 2>/dev/null)" || die "agent user $AGENT_USER does not exist"
dscl . -read "/Groups/$STORE_GROUP" >/dev/null 2>&1 || die "store group $STORE_GROUP does not exist"
[ "$svc_uid" != "$agent_uid" ] || die "service uid equals agent uid ($svc_uid); there is no OS boundary to establish"

echo "=============================================================================================="
echo " Genesis Phase 4.9s — publication-boundary cutover"
echo "   install tree : $INSTALL"
echo "   repo (source): $REPO"
echo "   daemon uid   : $SERVICE_USER ($svc_uid), group $SERVICE_GROUP ; store group $STORE_GROUP"
echo "   agent uid    : $AGENT_USER ($agent_uid)  (keeps owning $STORE_DIR)"
echo "   backup       : $BACKUP"
echo "   options      : WRITE_PLIST=$WRITE_PLIST  HARDEN_COMPANY_DIR=$HARDEN_COMPANY_DIR  DRY_RUN=$DRY_RUN"
echo "=============================================================================================="

# ---- Step 0: stop the daemon so code is not swapped under a running server --------------------------------
echo "[0/8] stop the daemon"
run "launchctl bootout system '$PLIST' 2>/dev/null || true"

# ---- Step 1: back up what we will replace or re-own -------------------------------------------------------
echo "[1/8] back up current install code and the plist to $BACKUP"
run "install -d -m 700 '$BACKUP'"
run "/usr/bin/rsync -a '$INSTALL/dashboard/' '$BACKUP/dashboard/'"
run "/usr/bin/rsync -a '$INSTALL/mcp/' '$BACKUP/mcp/'"
run "[ -f '$PLIST' ] && cp -p '$PLIST' '$BACKUP/com.genesis.dashboard.plist' || true"
# Record pre-cutover ownership/modes for audit and for the rollback's reference.
run "{ echo '# pre-cutover ownership (ls -lnd), captured $TS'; ls -lnd '$INSTALL' '$STORE_DIR' '$COMPANY_DIR' '$SERVE_DIR' '$INSTALL/dashboard' '$INSTALL/mcp' '$INSTALL/node_modules' '$INSTALL/gates.json' 2>&1; } > '$BACKUP/ownership.pre.txt'"
run "ln -sfn '$BACKUP' '$BACKUP_ROOT/latest'"
note "rollback will read $BACKUP_ROOT/latest"

# ---- Step 2: sync the reviewed hardened code into the install tree ----------------------------------------
echo "[2/8] copy reviewed dashboard/ and mcp/ from the repo into the install tree"
run "/usr/bin/rsync -a --delete '$REPO/dashboard/' '$INSTALL/dashboard/'"
run "/usr/bin/rsync -a --delete '$REPO/mcp/' '$INSTALL/mcp/'"

# ---- Step 3: re-own the code and the install top directory to root ----------------------------------------
# After this the agent uid can no longer modify the server it would have to subvert, gates.json, or deps.
# Top dir 0755 (world r-x) so both the agent (501) and the daemon (448) can still TRAVERSE into .genesis and
# company; only root can write at the top level.
echo "[3/8] re-own code + top dir to root (agent uid loses write to the TCB)"
for p in dashboard mcp scripts registry test node_modules; do
  [ -e "$INSTALL/$p" ] && run "chown -R root:wheel '$INSTALL/$p'" && run "chmod -R u=rwX,go=rX '$INSTALL/$p'"
done
for f in package.json package-lock.json .mcp.json gates.json README.md genesis.html .env.example .gitignore; do
  [ -e "$INSTALL/$f" ] && run "chown root:wheel '$INSTALL/$f'" && run "chmod 0644 '$INSTALL/$f'"
done
run "chown root:wheel '$INSTALL'"
run "chmod 0755 '$INSTALL'"

# ---- Step 4: event store stays agent-owned, group-shared so the daemon can READ it ------------------------
echo "[4/8] keep $STORE_DIR owned by $AGENT_USER, group $STORE_GROUP, setgid 2770 (daemon reads via group)"
run "chown -R '$AGENT_USER':'$STORE_GROUP' '$STORE_DIR'"
run "chmod 2770 '$STORE_DIR'"
run "find '$STORE_DIR' -maxdepth 1 -type f -exec chmod 0660 {} +"

# ---- Step 5: shared staging dir — agent (501) writes, daemon (448) reads via group ------------------------
echo "[5/8] provision $STAGE_DIR (agent writes staged artifacts; daemon reads them)"
run "install -d -o '$AGENT_USER' -g '$STORE_GROUP' -m 2770 '$STAGE_DIR'"
# Any artifacts already staged: make them group-readable so the 448 daemon can re-hash them.
run "[ -n \"\$(ls -A '$STAGE_DIR' 2>/dev/null)\" ] && { chown -R '$AGENT_USER':'$STORE_GROUP' '$STAGE_DIR'; find '$STAGE_DIR' -type f -exec chmod 0640 {} +; } || true"

# ---- Step 6: protect the served directory and its parent --------------------------------------------------
echo "[6/8] re-own the served dir to the daemon; protect its parent from agent-uid swap"
if [ "$HARDEN_COMPANY_DIR" = "1" ]; then
  # company/ -> root-owned, setgid + sticky, group rwx. 501 keeps creating its own files (plan.md, outbox...),
  # but can no longer delete or rename the 448-owned site dir (sticky + non-owned parent). See DECISION 2.
  run "chown root:'$STORE_GROUP' '$COMPANY_DIR'"
  run "chmod 3770 '$COMPANY_DIR'"
else
  note "HARDEN_COMPANY_DIR=0: leaving $COMPANY_DIR owned by $AGENT_USER — the directory-swap vector stays OPEN (documented)."
fi
run "install -d -o '$SERVICE_USER' -g '$STORE_GROUP' -m 2755 '$SERVE_DIR'"
run "chown -R '$SERVICE_USER':'$STORE_GROUP' '$SERVE_DIR'"
run "chmod 2755 '$SERVE_DIR'"
run "[ -f '$SERVE_DIR/index.html' ] && chmod 0644 '$SERVE_DIR/index.html' || true"

# ---- Step 7: make the daemon's fail-closed posture explicit in the plist ----------------------------------
echo "[7/8] write the LaunchDaemon plist"
if [ "$WRITE_PLIST" = "1" ]; then
  tmp_plist="$BACKUP/com.genesis.dashboard.plist.new"
  render_plist() {
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>UserName</key>
  <string>$SERVICE_USER</string>
  <key>GroupName</key>
  <string>$SERVICE_GROUP</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$INSTALL/dashboard/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>GENESIS_STATE_DIR</key>
    <string>$STORE_DIR</string>
    <key>GENESIS_COMPANY_DIR</key>
    <string>$COMPANY_DIR</string>
    <key>GENESIS_TOKEN_DIR</key>
    <string>$TOKEN_DIR</string>
    <!-- Phase 4.9s cutover: staged artifacts the founder promotes by digest live here (agent writes, daemon reads). -->
    <key>GENESIS_SITE_STAGE_DIR</key>
    <string>$STAGE_DIR</string>
    <!-- Fail-closed credential custody, made explicit rather than derived. -->
    <key>GENESIS_DASHBOARD_MODE</key>
    <string>service</string>
    <!-- The agent execution identity the service must be isolated FROM; server refuses to start if this == its own uid. -->
    <key>GENESIS_AGENT_UID</key>
    <string>$agent_uid</string>
    <key>GENESIS_HOST</key>
    <string>$HOST</string>
    <key>GENESIS_PORT</key>
    <string>$PORT</string>
    <key>NODE_ENV</key>
    <string>production</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/dashboard.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/dashboard.err.log</string>
</dict>
</plist>
PLIST
  }
  if [ "$DRY_RUN" = "1" ]; then
    echo "    [dry-run] would write $PLIST with GENESIS_SITE_STAGE_DIR, GENESIS_DASHBOARD_MODE=service, GENESIS_AGENT_UID=$agent_uid"
  else
    render_plist > "$tmp_plist"
    /usr/bin/plutil -lint "$tmp_plist" >/dev/null || die "rendered plist failed plutil -lint; not installing"
    install -m 0644 -o root -g wheel "$tmp_plist" "$PLIST"
  fi
else
  note "WRITE_PLIST=0: leaving the installed plist unchanged (server will derive mode/agent-uid/stage-dir)."
fi

# ---- Step 8: reload the daemon ----------------------------------------------------------------------------
echo "[8/8] load the daemon"
run "launchctl bootstrap system '$PLIST'"
run "launchctl enable 'system/$LABEL'"

echo
echo "=============================================================================================="
echo " Cutover complete$([ "$DRY_RUN" = "1" ] && echo ' (dry-run)'). Post-checks:"
if [ "$DRY_RUN" != "1" ]; then
  sleep 1
  echo "  daemon state : $(launchctl print "system/$LABEL" 2>/dev/null | awk -F'= ' '/state =/{print $2; exit}')"
  echo "  health (expect 401/auth-redirect, NOT a crash):"
  curl -s -o /dev/null -w '    HTTP %{http_code}\n' "http://$HOST:$PORT/" || echo "    (no response — check $LOG_DIR/dashboard.err.log)"
  echo "  resulting ownership:"
  ls -lnd "$INSTALL" "$STORE_DIR" "$STAGE_DIR" "$COMPANY_DIR" "$SERVE_DIR" "$INSTALL/dashboard" 2>&1 | sed 's/^/    /'
fi
echo
echo " NEXT (as the founder, NOT root): run the §10 real-OS verification —"
echo "   1. As $AGENT_USER, confirm you CANNOT write $SERVE_DIR/index.html directly."
echo "   2. As $AGENT_USER, confirm you CANNOT delete/rename $SERVE_DIR (parent is root+sticky)."
echo "   3. Stage via deploy_site, then promote the digest with the token; confirm the served bytes match."
echo "   4. Confirm the agent still CAN write $STORE_DIR and company/ working files (plan.md, outbox/)."
echo " To undo everything: sudo ./41-publication-boundary-rollback.sh"
echo "=============================================================================================="
