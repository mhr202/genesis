#!/bin/bash
#
# 41-publication-boundary-rollback.sh — undo 40-publication-boundary-cutover.sh.
#
# Restores the install tree to its pre-cutover state: the dashboard/ and mcp/ code that was replaced, and
# agent-uid (your login user) ownership of the whole tree with the modes it had before (top 0750, company 0755,
# company/site 0755, code 0755). Reloads the daemon from the backed-up plist. Run with sudo.
#
# It reads the most recent backup that the cutover wrote (via the 'latest' symlink), unless you pass a backup
# directory explicitly:
#   sudo ./41-publication-boundary-rollback.sh
#   sudo ./41-publication-boundary-rollback.sh /usr/local/var/genesis-cutover-backups/20261106-121314
#   sudo DRY_RUN=1 ./41-publication-boundary-rollback.sh
#
# NOTE: rollback restores OWNERSHIP and the replaced code. It does not try to reconstruct per-file modes of
# every store/company child; it sets the directory modes that were in effect before the cutover. The store
# contents and company content are never deleted by either script.

set -euo pipefail

INSTALL="${GENESIS_INSTALL_DIR:-/usr/local/genesis}"
AGENT_USER="${GENESIS_AGENT_USER:-${SUDO_USER:-$(id -un)}}"
STORE_GROUP="${GENESIS_STORE_GROUP:-_genesisstore}"
PLIST="${GENESIS_PLIST:-/Library/LaunchDaemons/com.genesis.dashboard.plist}"
LABEL="com.genesis.dashboard"
BACKUP_ROOT="${GENESIS_BACKUP_ROOT:-/usr/local/var/genesis-cutover-backups}"
DRY_RUN="${DRY_RUN:-0}"

STORE_DIR="$INSTALL/.genesis"
COMPANY_DIR="$INSTALL/company"
SERVE_DIR="$INSTALL/company/site"

die() { echo "error: $*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = "1" ]; then echo "    [dry-run] $*"; else eval "$*"; fi; }

[ "$(id -u)" -eq 0 ] || die "run with sudo"
BACKUP="${1:-$BACKUP_ROOT/latest}"
[ -d "$BACKUP" ] || die "backup dir not found: $BACKUP (pass one explicitly)"
[ -d "$INSTALL/dashboard" ] || die "INSTALL ($INSTALL) does not look like the Genesis install tree"

echo "=============================================================================================="
echo " Genesis Phase 4.9s — publication-boundary ROLLBACK"
echo "   install : $INSTALL"
echo "   backup  : $(readlink -f "$BACKUP" 2>/dev/null || echo "$BACKUP")"
echo "   DRY_RUN : $DRY_RUN"
echo "=============================================================================================="

echo "[1/5] stop the daemon"
run "launchctl bootout system '$PLIST' 2>/dev/null || true"

echo "[2/5] restore the replaced code (dashboard/, mcp/) from the backup"
[ -d "$BACKUP/dashboard" ] && run "/usr/bin/rsync -a --delete '$BACKUP/dashboard/' '$INSTALL/dashboard/'" || echo "  (no dashboard/ in backup; skipping)"
[ -d "$BACKUP/mcp" ] && run "/usr/bin/rsync -a --delete '$BACKUP/mcp/' '$INSTALL/mcp/'" || echo "  (no mcp/ in backup; skipping)"

echo "[3/5] return ownership of the whole tree to $AGENT_USER (pre-cutover state)"
run "chown -R '$AGENT_USER':'$STORE_GROUP' '$INSTALL'"
run "chmod 0750 '$INSTALL'"
run "chmod 0755 '$COMPANY_DIR'"
run "[ -d '$SERVE_DIR' ] && chmod 0755 '$SERVE_DIR' || true"
# The store keeps its group-shared setgid mode (this predates the cutover; setup-dashboard-service.sh sets it).
run "chmod 2770 '$STORE_DIR'"

echo "[4/5] restore the plist from the backup"
if [ -f "$BACKUP/com.genesis.dashboard.plist" ]; then
  run "install -m 0644 -o root -g wheel '$BACKUP/com.genesis.dashboard.plist' '$PLIST'"
else
  echo "  (no plist in backup; leaving the current $PLIST in place)"
fi

echo "[5/5] reload the daemon"
run "launchctl bootstrap system '$PLIST'"
run "launchctl enable 'system/$LABEL'"

echo
echo "Rollback complete$([ "$DRY_RUN" = "1" ] && echo ' (dry-run)'). The install tree is agent-uid-owned again, as before the cutover."
echo "The staging dir $STORE_DIR/pending-site is left in place (harmless). Remove it by hand if you wish."
