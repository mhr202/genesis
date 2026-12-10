#!/bin/bash
#
# setup-dashboard-service.sh — one-time privileged setup for the Genesis dashboard service identity.
# Phase 4.9s / S1, Option A (ADR-002 §"separate OS user", the T1a credential-custody boundary).
#
# WHAT THIS DOES (and why it needs sudo — the agent/Claude cannot and must not run it):
#   1. Creates a dedicated service user + group that owns the dashboard token. The agent uid can no longer
#      read the token, because it is a different OS user. This is the kernel boundary ADR-002 named.
#   2. Creates a shared store group so the service user can READ the append-only store the agent WRITES.
#   3. Creates a token directory (0700, service user) and a log directory (0700, service user).
#   4. Installs the launchd LaunchDaemon from the template and loads it.
#
# WHAT IT DELIBERATELY DOES NOT DO:
#   - It does not touch the founder's login, password, or any security setting.
#   - It does not widen the network bind (the service stays on loopback; S2 is on by default).
#   - It does not move or rewrite the store; the store stays a single file the agent uid owns and writes.
#
# USAGE:
#   sudo ./setup-dashboard-service.sh install        # create identity + perms + load the daemon
#   sudo ./setup-dashboard-service.sh uninstall       # unload the daemon and remove the identity + token dir
#   sudo ./setup-dashboard-service.sh status          # show what exists
#
# The store directory is NOT deleted by uninstall. Run verify-isolation.sh afterwards (as the founder, not
# root) to confirm the agent uid genuinely cannot read the token.

set -euo pipefail

SERVICE_USER="_genesisdash"
SERVICE_GROUP="_genesisdash"
STORE_GROUP="_genesisstore"
TOKEN_DIR="/usr/local/var/genesis-dashboard"
LOG_DIR="/usr/local/var/log/genesis-dashboard"
PLIST_DEST="/Library/LaunchDaemons/com.genesis.dashboard.plist"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${GENESIS_PROJECT_DIR:-$(cd "$HERE/../../.." && pwd)}"
TEMPLATE="$HERE/com.genesis.dashboard.plist.template"
# The human who will own the store and open Mission Control. Under sudo, SUDO_USER is that person.
FOUNDER_USER="${GENESIS_FOUNDER_USER:-${SUDO_USER:-}}"

die() { echo "error: $*" >&2; exit 1; }
require_root() { [ "$(id -u)" -eq 0 ] || die "this must be run with sudo (it creates an OS user and a LaunchDaemon)"; }

# Lowest free uid/gid below 500 (Apple reserves <500 for system/service accounts), scanning down from 450.
free_id() {
  local id=450
  while :; do
    if ! dscl . -read "/Users/uid/$id" >/dev/null 2>&1 \
       && ! dscl . -list /Users UniqueID 2>/dev/null | awk '{print $2}' | grep -qx "$id" \
       && ! dscl . -list /Groups PrimaryGroupID 2>/dev/null | awk '{print $2}' | grep -qx "$id"; then
      echo "$id"; return
    fi
    id=$((id - 1)); [ "$id" -gt 1 ] || die "no free service id below 450"
  done
}

group_exists() { dscl . -read "/Groups/$1" >/dev/null 2>&1; }
user_exists()  { dscl . -read "/Users/$1"  >/dev/null 2>&1; }

create_group() { # name gid
  local name="$1" gid="$2"
  group_exists "$name" && { echo "  group $name already exists"; return; }
  dscl . -create "/Groups/$name"
  dscl . -create "/Groups/$name" PrimaryGroupID "$gid"
  dscl . -create "/Groups/$name" RealName "Genesis service group $name"
  echo "  created group $name (gid $gid)"
}

append_member() { # group member
  local group="$1" member="$2"
  [ -n "$member" ] || return 0
  if dscl . -read "/Groups/$group" GroupMembership 2>/dev/null | tr ' ' '\n' | grep -qx "$member"; then
    echo "  $member already in $group"
  else
    dscl . -append "/Groups/$group" GroupMembership "$member"
    echo "  added $member to $group"
  fi
}

do_install() {
  require_root
  [ -f "$TEMPLATE" ] || die "plist template not found at $TEMPLATE"
  [ -d "$PROJECT_DIR/dashboard" ] || die "PROJECT_DIR ($PROJECT_DIR) does not look like the Genesis repo"
  [ -n "$FOUNDER_USER" ] || die "cannot determine the founder user; re-run with GENESIS_FOUNDER_USER=<you> sudo -E ./setup-dashboard-service.sh install"
  local node_bin; node_bin="$(command -v node || true)"
  [ -n "$node_bin" ] || die "node not found on PATH; install Node or set it in the plist by hand"

  echo "Project:      $PROJECT_DIR"
  echo "Founder user: $FOUNDER_USER"
  echo "Node:         $node_bin"

  echo "[1/5] service + store groups"
  group_exists "$SERVICE_GROUP" || create_group "$SERVICE_GROUP" "$(free_id)"
  group_exists "$STORE_GROUP"   || create_group "$STORE_GROUP"   "$(free_id)"
  local svc_gid
  svc_gid="$(dscl . -read "/Groups/$SERVICE_GROUP" PrimaryGroupID | awk '{print $2}')"

  echo "[2/5] service user $SERVICE_USER"
  if user_exists "$SERVICE_USER"; then
    echo "  user $SERVICE_USER already exists"
  else
    local uid; uid="$(free_id)"
    dscl . -create "/Users/$SERVICE_USER"
    dscl . -create "/Users/$SERVICE_USER" UserShell /usr/bin/false
    dscl . -create "/Users/$SERVICE_USER" RealName "Genesis Dashboard Service"
    dscl . -create "/Users/$SERVICE_USER" UniqueID "$uid"
    dscl . -create "/Users/$SERVICE_USER" PrimaryGroupID "$svc_gid"
    dscl . -create "/Users/$SERVICE_USER" NFSHomeDirectory /var/empty
    dscl . -create "/Users/$SERVICE_USER" Password '*'   # no login, no password auth
    # Hide the service account from the macOS login window.
    dscl . -create "/Users/$SERVICE_USER" IsHidden 1
    echo "  created user $SERVICE_USER (uid $uid)"
  fi
  # Both the founder and the service user belong to the store group (founder writes, service reads).
  append_member "$STORE_GROUP" "$FOUNDER_USER"
  append_member "$STORE_GROUP" "$SERVICE_USER"

  echo "[3/5] token dir ($TOKEN_DIR) and log dir ($LOG_DIR), owned 0700 by $SERVICE_USER"
  install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 700 "$TOKEN_DIR"
  install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 700 "$LOG_DIR"

  echo "[4/5] store perms: group=$STORE_GROUP, setgid dir so new rows inherit the group"
  local store_dir="$PROJECT_DIR/.genesis"
  if [ -d "$store_dir" ]; then
    chgrp -R "$STORE_GROUP" "$store_dir"
    chmod 2770 "$store_dir"                      # rwx for owner+group, setgid for inheritance
    find "$store_dir" -type f -exec chmod 660 {} \;   # db + -wal + -shm: group read/write (WAL readers need it)
    echo "  NOTE: the store writer (the MCP server / sprints) must run with umask 002 so NEW -wal/-shm files"
    echo "        stay group-writable. The repo's start scripts set this; see the README if you launch by hand."
  else
    echo "  store dir $store_dir does not exist yet; it will inherit perms when first written."
    echo "  Re-run '$0 install' after the first sprint, OR ensure umask 002 on the writer."
  fi

  echo "[5/5] install + load the LaunchDaemon"
  # The agent execution identity the credential dir must be isolated from: the founder uid that owns the store.
  # Written into the plist so the server's same-uid refusal has an explicit, unambiguous value to check against.
  local founder_uid; founder_uid="$(id -u "$FOUNDER_USER" 2>/dev/null || true)"
  [ -n "$founder_uid" ] || die "cannot resolve the uid of founder user '$FOUNDER_USER' (id -u failed)"
  sed -e "s#@SERVICE_USER@#$SERVICE_USER#g" \
      -e "s#@SERVICE_GROUP@#$SERVICE_GROUP#g" \
      -e "s#@NODE_BIN@#$node_bin#g" \
      -e "s#@PROJECT_DIR@#$PROJECT_DIR#g" \
      -e "s#@TOKEN_DIR@#$TOKEN_DIR#g" \
      -e "s#@AGENT_UID@#$founder_uid#g" \
      -e "s#@LOG_DIR@#$LOG_DIR#g" \
      "$TEMPLATE" > "$PLIST_DEST"
  chown root:wheel "$PLIST_DEST"
  chmod 644 "$PLIST_DEST"
  # bootout first so a re-run reloads cleanly; ignore the error when it is not yet loaded.
  launchctl bootout system "$PLIST_DEST" 2>/dev/null || true
  launchctl bootstrap system "$PLIST_DEST"
  launchctl enable "system/com.genesis.dashboard"
  echo
  echo "Done. The dashboard runs as $SERVICE_USER. The token is at $TOKEN_DIR/dashboard.token (0600, $SERVICE_USER)."
  echo "The server does NOT print the raw token to its log; retrieve the token value from the token file:"
  echo "  sudo -u $SERVICE_USER cat $TOKEN_DIR/dashboard.token"
  echo "(The logs under $LOG_DIR hold only the /auth URL and the token-file path, never the token itself.)"
  echo "Then verify the boundary as yourself (NOT root):  ./verify-isolation.sh"
}

do_uninstall() {
  require_root
  echo "unloading the LaunchDaemon"
  launchctl bootout system "$PLIST_DEST" 2>/dev/null || true
  rm -f "$PLIST_DEST"
  echo "removing the token dir and log dir"
  rm -rf "$TOKEN_DIR" "$LOG_DIR"
  echo "removing the service user and groups (store perms left as-is; the store is not deleted)"
  user_exists "$SERVICE_USER" && dscl . -delete "/Users/$SERVICE_USER" || true
  group_exists "$SERVICE_GROUP" && dscl . -delete "/Groups/$SERVICE_GROUP" || true
  group_exists "$STORE_GROUP" && dscl . -delete "/Groups/$STORE_GROUP" || true
  echo "done. The store directory's group may still be $STORE_GROUP; reset it with chgrp if you wish."
}

do_status() {
  echo "service user : $(user_exists "$SERVICE_USER" && echo present || echo absent)"
  echo "service group: $(group_exists "$SERVICE_GROUP" && echo present || echo absent)"
  echo "store group  : $(group_exists "$STORE_GROUP" && echo present || echo absent)"
  echo "token dir    : $([ -d "$TOKEN_DIR" ] && ls -ld "$TOKEN_DIR" || echo absent)"
  echo "plist        : $([ -f "$PLIST_DEST" ] && echo "$PLIST_DEST" || echo absent)"
  launchctl print "system/com.genesis.dashboard" >/dev/null 2>&1 && echo "daemon       : loaded" || echo "daemon       : not loaded"
}

case "${1:-}" in
  install)   do_install ;;
  uninstall) do_uninstall ;;
  status)    do_status ;;
  *) echo "usage: sudo $0 {install|uninstall|status}" >&2; exit 2 ;;
esac
