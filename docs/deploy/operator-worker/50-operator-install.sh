#!/bin/bash
#
# 50-operator-install.sh — privileged, founder-run install of the Genesis operator worker (Phase 6.1).
# The agent (Claude, uid 501) never runs this. It defaults to a DRY RUN that only prints what it would do.
#
#   sudo DRY_RUN=0 REF=<git commit> ./50-operator-install.sh install
#   sudo DRY_RUN=0 FOUNDER_PUBKEY=~/genesis-founder-key/founder.pub.pem ./50-operator-install.sh pin-key
#   sudo DRY_RUN=0 ./50-operator-install.sh uninstall           # removes the daemon and wrappers; keeps state + logs
#
# WHAT IT BUILDS, AND WHY EACH PIECE CLOSES A SPECIFIC HOLE
#   _genesisop (new service user)  runs the worker. Its credential, its database and its STOP switch live in 0700
#                                  directories it owns, so the agent uid cannot read the Gmail token (and send mail
#                                  around every limit), cannot rewrite operator.db (and reset counters), and cannot
#                                  remove STOP or a revocation.
#   /usr/local/genesis/runtime/node  the official nodejs.org build, downloaded and checksum-verified HERE, root-owned.
#                                  Both daemons stop executing /opt/homebrew/bin/node, which is owned by uid 501 and
#                                  loads ~95 libraries from the 501-owned /opt/homebrew (a pre-existing gap in the
#                                  4.9s boundary: the agent could replace the dashboard daemon's executable).
#   code from a git commit (REF)   what is installed is exactly `git archive REF`, root-owned, so it can be reviewed as
#                                  a diff before install and cannot be edited afterwards by uid 501.
#   config/founder-authority.pub.pem  root-owned; the agent cannot swap in its own verification key.
#   bin/genesis-*                  root-owned wrappers with a scrubbed environment (no NODE_OPTIONS injection), the only
#                                  supported way for the founder to sign, connect Gmail, or administer the worker.
#   LaunchDaemon com.genesis.operator  starts at boot (no login needed), restarts on any exit, one instance per label.
set -euo pipefail

DRY_RUN="${DRY_RUN:-1}"
ACTION="${1:-install}"
INSTALL="/usr/local/genesis"
SERVICE="_genesisop"
BASE="/var/db/genesis-operator"
LOGS="/var/log/genesis-operator"
LABEL="com.genesis.operator"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
DASH_PLIST="/Library/LaunchDaemons/com.genesis.dashboard.plist"
SENDER="${SENDER:?set SENDER to the address the worker sends from}"
NODE_VERSION="${NODE_VERSION:-v22.20.0}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${GENESIS_PROJECT_DIR:-$(cd "$HERE/../../.." && pwd)}"
REF="${REF:-HEAD}"
FILES="package.json gates.json mcp/actions.js mcp/collaboration.js mcp/common.js mcp/grounding.js mcp/mail.js mcp/messaging.js mcp/missioncontrol.js mcp/operator.js mcp/recruitment.js mcp/registry.js mcp/store.js mcp/transport.js scripts/operator.js scripts/founder-authorize.js scripts/gmail-connect.js scripts/operator-smoke.js dashboard/server.js dashboard/toon.html"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = "0" ]; then "$@"; else printf 'DRY_RUN: %s\n' "$*"; fi; }
write() { # write <path> <mode> <owner:group> ; content on stdin
  if [ "$DRY_RUN" = "0" ]; then local t; t="$(mktemp)"; cat >"$t"; install -m "$2" -o "${3%%:*}" -g "${3##*:}" "$t" "$1"; rm -f "$t";
  else printf 'DRY_RUN: write %s (mode %s, %s):\n' "$1" "$2" "$3"; sed 's/^/    | /'; fi; }
require_root() { [ "$DRY_RUN" != "0" ] || [ "$(id -u)" -eq 0 ] || die "run with sudo (DRY_RUN=0 creates a user, root-owned files and a LaunchDaemon)"; }
user_exists()  { dscl . -read "/Users/$1" >/dev/null 2>&1; }
group_exists() { dscl . -read "/Groups/$1" >/dev/null 2>&1; }
free_id() { local id=447; while :; do
  if ! dscl . -list /Users UniqueID 2>/dev/null | awk '{print $2}' | grep -qx "$id" && ! dscl . -list /Groups PrimaryGroupID 2>/dev/null | awk '{print $2}' | grep -qx "$id"; then echo "$id"; return; fi
  id=$((id - 1)); [ "$id" -gt 300 ] || die "no free service id"; done; }

install_runtime() {
  say "== 1. trusted node runtime ($NODE_VERSION, official build, checksum-verified)"
  local arch; arch="$(uname -m)"; [ "$arch" = "arm64" ] || [ "$arch" = "x86_64" ] || die "unsupported arch $arch"
  local plat="darwin-${arch/x86_64/x64}" tmp; tmp="$(mktemp -d)"
  local tgz="node-$NODE_VERSION-$plat.tar.gz" url="https://nodejs.org/dist/$NODE_VERSION"
  run curl -fsSL --proto '=https' -o "$tmp/$tgz" "$url/$tgz"
  run curl -fsSL --proto '=https' -o "$tmp/SHASUMS256.txt" "$url/SHASUMS256.txt"
  if [ "$DRY_RUN" = "0" ]; then
    local want got; want="$(awk -v f="$tgz" '$2==f{print $1}' "$tmp/SHASUMS256.txt")"; got="$(shasum -a 256 "$tmp/$tgz" | awk '{print $1}')"
    [ -n "$want" ] && [ "$want" = "$got" ] || die "checksum mismatch for $tgz (want $want, got $got)"
    say "   sha256 $got matches nodejs.org SHASUMS256.txt"
    tar -xzf "$tmp/$tgz" -C "$tmp" "node-$NODE_VERSION-$plat/bin/node"
  fi
  run install -d -o root -g wheel -m 0755 "$INSTALL/runtime"
  run install -o root -g wheel -m 0755 "$tmp/node-$NODE_VERSION-$plat/bin/node" "$INSTALL/runtime/node"
  run rm -rf "$tmp"
}

install_identity() {
  say "== 2. service identity $SERVICE (no login, no home, no shell)"
  if user_exists "$SERVICE"; then say "   $SERVICE exists ($(dscl . -read /Users/$SERVICE UniqueID | awk '{print $2}'))"; return; fi
  local id; id="$(free_id)"
  group_exists "$SERVICE" || { run dscl . -create "/Groups/$SERVICE"; run dscl . -create "/Groups/$SERVICE" PrimaryGroupID "$id"; run dscl . -create "/Groups/$SERVICE" RealName "Genesis operator worker"; }
  run dscl . -create "/Users/$SERVICE"
  run dscl . -create "/Users/$SERVICE" UniqueID "$id"
  run dscl . -create "/Users/$SERVICE" PrimaryGroupID "$id"
  run dscl . -create "/Users/$SERVICE" UserShell /usr/bin/false
  run dscl . -create "/Users/$SERVICE" NFSHomeDirectory /var/empty
  run dscl . -create "/Users/$SERVICE" RealName "Genesis operator worker"
  run dscl . -create "/Users/$SERVICE" IsHidden 1
  run dscl . -create "/Users/$SERVICE" Password '*'
  # Deliberately NOT a member of $STORE_GROUP: the worker never opens the agent-writable event store (an SQLite file
  # uid 501 can craft is untrusted input). The dashboard reads the worker's own snapshot instead.
}

install_dirs() {
  say "== 3. private state, secrets, published snapshot, logs"
  run install -d -o root -g wheel -m 0755 "$BASE"
  run install -d -o "$SERVICE" -g "$SERVICE" -m 0700 "$BASE/state"     # operator.db, STOP, lock: nobody else
  run install -d -o "$SERVICE" -g "$SERVICE" -m 0700 "$BASE/secrets"   # gmail-oauth.json (0600): nobody else
  run install -d -o "$SERVICE" -g wheel -m 0755 "$BASE/public"         # operator-snapshot.json: read-only view
  run install -d -o "$SERVICE" -g wheel -m 0755 "$LOGS"
  write /etc/newsyslog.d/genesis-operator.conf 0644 root:wheel <<EOF
# logfilename                          [owner:group]          mode count size(KB) when flags
$LOGS/operator.log                     $SERVICE:$SERVICE      644  14    2048     *    J
$LOGS/operator.err.log                 $SERVICE:$SERVICE      644  14    2048     *    J
EOF
}

install_code() {
  say "== 4. code from git $REF (root-owned; review with: git -C $SRC show --stat $REF)"
  git -C "$SRC" rev-parse --verify "$REF^{commit}" >/dev/null || die "REF $REF is not a commit in $SRC"
  local commit tmp; commit="$(git -C "$SRC" rev-parse "$REF")"; tmp="$(mktemp -d)"
  for f in $FILES; do git -C "$SRC" cat-file -e "$commit:$f" 2>/dev/null || die "commit $commit has no $f: commit the Phase 6/6.1 code first, review it, and pass REF=<that commit>"; done
  run sh -c "git -C '$SRC' archive '$commit' -- $FILES | tar -x -C '$tmp'"
  for f in $FILES; do
    run install -d -o root -g wheel -m 0755 "$INSTALL/$(dirname "$f")"
    run install -o root -g wheel -m 0644 "$tmp/$f" "$INSTALL/$f"
  done
  run install -d -o root -g wheel -m 0755 "$INSTALL/config" "$INSTALL/bin"
  printf '%s\n' "$commit" | write "$INSTALL/config/installed-commit" 0644 root:wheel
  run rm -rf "$tmp"
  say "   installed commit $commit"
}

install_wrappers() {
  say "== 5. root-owned wrappers (scrubbed environment: no NODE_OPTIONS, no PATH tricks)"
  local NODE="$INSTALL/runtime/node" ENV="/usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8"
  local COMMON="--state-dir $BASE/state --pubkey $INSTALL/config/founder-authority.pub.pem"
  write "$INSTALL/bin/genesis-op" 0755 root:wheel <<EOF
#!/bin/sh
# Administer the operator as its service user. Usage: sudo $INSTALL/bin/genesis-op status|import -|revoke ID|stop|resume|probe ID|classify ID CLASS|drafts|escalations|resolve ID|create-workflow -|audit-verify
[ "\$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
exec /usr/bin/sudo -u $SERVICE $ENV HOME=/var/empty TERM="\${TERM:-dumb}" $NODE --no-warnings $INSTALL/scripts/operator.js "\$@" $COMMON
EOF
  write "$INSTALL/bin/genesis-authorize" 0755 root:wheel <<EOF
#!/bin/sh
# Founder signing tool from root-owned code. Runs as YOU (not root). Usage: $INSTALL/bin/genesis-authorize keygen --out-dir DIR | sign PROPOSAL --key KEY --out SIGNED
exec $ENV HOME="\$HOME" TERM="\${TERM:-dumb}" $NODE --no-warnings $INSTALL/scripts/founder-authorize.js "\$@"
EOF
  write "$INSTALL/bin/genesis-gmail-connect" 0755 root:wheel <<EOF
#!/bin/sh
# Connect $SENDER. Usage: sudo $INSTALL/bin/genesis-gmail-connect /path/to/client_secret.json
[ "\$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
[ -f "\$1" ] || { echo "usage: sudo \$0 /path/to/client_secret.json (OAuth client of type Desktop app)" >&2; exit 2; }
/bin/cat "\$1" | /usr/bin/sudo -u $SERVICE $ENV HOME=/var/empty $NODE --no-warnings $INSTALL/scripts/gmail-connect.js --sender $SENDER --read-mode metadata --client-json - --out $BASE/secrets/gmail-oauth.json
EOF
}

install_daemons() {
  say "== 6. LaunchDaemon $LABEL (boot start, restart on exit, single instance)"
  write "$PLIST" 0644 root:wheel <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>UserName</key><string>$SERVICE</string>
  <key>GroupName</key><string>$SERVICE</string>
  <key>ProgramArguments</key><array>
    <string>$INSTALL/runtime/node</string><string>--no-warnings</string><string>$INSTALL/scripts/operator.js</string><string>run</string>
    <string>--provider</string><string>gmail</string><string>--sender</string><string>$SENDER</string><string>--read-mode</string><string>metadata</string>
    <string>--credentials</string><string>$BASE/secrets/gmail-oauth.json</string>
    <string>--state-dir</string><string>$BASE/state</string>
    <string>--pubkey</string><string>$INSTALL/config/founder-authority.pub.pem</string>
    <string>--snapshot-out</string><string>$BASE/public/operator-snapshot.json</string>
    <string>--no-mirror</string>
    <string>--interval</string><string>60</string><string>--poll-minutes</string><string>5</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string><key>NODE_ENV</key><string>production</string></dict>
  <key>WorkingDirectory</key><string>$INSTALL</string>
  <key>Umask</key><integer>18</integer>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOGS/operator.log</string>
  <key>StandardErrorPath</key><string>$LOGS/operator.err.log</string>
</dict></plist>
EOF
  run plutil -lint "$PLIST"
  launchctl print "system/$LABEL" >/dev/null 2>&1 && run launchctl bootout "system/$LABEL" || true
  run launchctl bootstrap system "$PLIST"
  say "== 7. dashboard daemon: trusted runtime + operator snapshot (its uid cannot open operator.db)"
  if [ -f "$DASH_PLIST" ]; then
    run /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $INSTALL/runtime/node" "$DASH_PLIST"
    run /usr/libexec/PlistBuddy -c "Delete :EnvironmentVariables:GENESIS_OPERATOR_SNAPSHOT" "$DASH_PLIST" || true
    run /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:GENESIS_OPERATOR_SNAPSHOT string $BASE/public/operator-snapshot.json" "$DASH_PLIST"
    run launchctl bootout system/com.genesis.dashboard || true
    run launchctl bootstrap system "$DASH_PLIST"
  else say "   (no dashboard daemon installed; skipped)"; fi
}

register_e1() {
  local spec="$SRC/company/venture-lab/phase6/E1-discovery-001.experiment.json"
  [ -f "$spec" ] || { say "   (no E1 experiment file; skipped)"; return; }
  say "== 8. register the E1 experiment (Level 1: it waits for your signed authorization; nothing is sent)"
  run sh -c "'$INSTALL/bin/genesis-op' create-workflow - < '$spec'"
}

pin_key() {
  [ -n "${FOUNDER_PUBKEY:-}" ] && [ -f "$FOUNDER_PUBKEY" ] || die "set FOUNDER_PUBKEY to your founder.pub.pem"
  grep -q "BEGIN PUBLIC KEY" "$FOUNDER_PUBKEY" || die "$FOUNDER_PUBKEY is not a PEM public key"
  run install -o root -g wheel -m 0644 "$FOUNDER_PUBKEY" "$INSTALL/config/founder-authority.pub.pem"
  say "   pinned. key id: $(/usr/bin/env -i "$INSTALL/runtime/node" -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(c.createPublicKey(f.readFileSync(process.argv[1])).export({type:"spki",format:"der"})).digest("hex").slice(0,16))' "$FOUNDER_PUBKEY") (compare with the id genesis-authorize keygen printed)"
  run launchctl kickstart -k "system/$LABEL" || true
}

uninstall() {
  run launchctl bootout "system/$LABEL" || true
  run rm -f "$PLIST" "$INSTALL/bin/genesis-op" "$INSTALL/bin/genesis-authorize" "$INSTALL/bin/genesis-gmail-connect" /etc/newsyslog.d/genesis-operator.conf
  say "kept: $BASE (state, secrets, snapshot) and $LOGS. Remove them yourself if you mean to."
}

require_root
[ "$DRY_RUN" = "0" ] || say "DRY RUN — nothing will change. Re-run with sudo DRY_RUN=0 to apply."
case "$ACTION" in
  install) install_runtime; install_identity; install_dirs; install_code; install_wrappers; install_daemons; register_e1
           say ""; say "Next: run $HERE/51-verify-operator.sh as yourself (NOT with sudo)." ;;
  pin-key) pin_key ;;
  uninstall) uninstall ;;
  *) die "usage: $0 install|pin-key|uninstall" ;;
esac
