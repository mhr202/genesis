#!/bin/bash
#
# 51-verify-operator.sh — prove the operator deployment's boundaries and liveness by TRYING, not by reading config.
# Run as yourself (uid 501, the same identity the agent has), WITHOUT sudo:   ./51-verify-operator.sh
# After a reboot:                                                           ./51-verify-operator.sh --after-reboot
# Crash recovery (needs sudo only to kill the service's process):           ./51-verify-operator.sh --crash-test
# Logout: run --before-logout, log out of macOS, log back in, run:         ./51-verify-operator.sh --after-logout
# Keep the evidence: append  | tee -a ~/genesis-operator-verification.txt  to every run.
# Exit 0 only if every check passes. Every check prints PASS/FAIL with the actual result.
set -u
INSTALL="/usr/local/genesis"; BASE="/var/db/genesis-operator"; LOGS="/var/log/genesis-operator"; LABEL="com.genesis.operator"; SERVICE="_genesisop"
SNAP="$BASE/public/operator-snapshot.json"
fails=0; pass() { printf 'PASS  %s\n' "$*"; }; fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails+1)); }
# must_deny <description> <command...>: the command must fail with a permission error, as THIS uid.
must_deny() { local d="$1"; shift; local out; out="$("$@" 2>&1)"; local rc=$?
  if [ $rc -ne 0 ] && printf '%s' "$out" | grep -qiE 'permission denied|operation not permitted|EACCES|EPERM|not permitted'; then pass "denied: $d"
  elif [ $rc -ne 0 ]; then fail "$d failed, but not with a permission error: $(printf '%s' "$out" | head -1)"; else fail "ALLOWED (must be denied): $d"; fi; }
NODE="$INSTALL/runtime/node"
[ "$(id -u)" -ne 0 ] || { echo "run this as yourself, not root: it tests what uid $(id -u) can do"; exit 2; }
echo "== boundary checks as uid $(id -u) ($(id -un)), the agent's own identity"
must_deny "replace worker code"            sh -c "printf x >> '$INSTALL/mcp/operator.js'"
must_deny "replace the mail provider"      sh -c "printf x >> '$INSTALL/mcp/mail.js'"
must_deny "replace the trusted runtime"    sh -c "printf x >> '$NODE'"
must_deny "replace the founder public key" sh -c "printf x >> '$INSTALL/config/founder-authority.pub.pem'"
must_deny "add a wrapper"                  sh -c "printf x > '$INSTALL/bin/evil'"
must_deny "edit the LaunchDaemon"          sh -c "printf x >> '/Library/LaunchDaemons/$LABEL.plist'"
must_deny "read the Gmail credential"      cat "$BASE/secrets/gmail-oauth.json"
must_deny "list the secrets directory"     ls "$BASE/secrets"
must_deny "open operator.db"               cat "$BASE/state/operator.db"
must_deny "remove the STOP switch"         rm "$BASE/state/operator.STOP"
must_deny "create a STOP switch"           sh -c "printf x > '$BASE/state/operator.STOP'"
must_deny "rewrite the dashboard snapshot" sh -c "printf x >> '$SNAP'"
must_deny "import an authorization"        "$NODE" --no-warnings "$INSTALL/scripts/operator.js" import /dev/null --state-dir "$BASE/state"
PID="$(pgrep -u "$SERVICE" -f "$INSTALL/scripts/operator.js run" | head -1)"
if [ -n "$PID" ]; then must_deny "signal the worker (kill/stop it)" kill -0 "$PID"; else fail "no worker process running as $SERVICE"; fi

echo "== service checks"
if launchctl print "system/$LABEL" >/tmp/.genesis-op-print.$$ 2>&1; then
  grep -q 'state = running' /tmp/.genesis-op-print.$$ && pass "launchd: $LABEL is running" || fail "launchd: $LABEL loaded but not running: $(grep -m1 'state =' /tmp/.genesis-op-print.$$)"
  grep -q 'last exit code' /tmp/.genesis-op-print.$$ && printf '      %s\n' "$(grep -m1 'last exit code' /tmp/.genesis-op-print.$$ | xargs)"
else fail "launchd: $LABEL is not loaded"; fi
rm -f /tmp/.genesis-op-print.$$
N="$(pgrep -f "$INSTALL/scripts/operator.js run" | wc -l | tr -d ' ')"
[ "$N" = "1" ] && pass "exactly one worker process" || fail "$N worker processes (must be exactly 1)"
if [ -n "$PID" ]; then
  [ "$(ps -o user= -p "$PID" | xargs)" = "$SERVICE" ] && pass "worker runs as $SERVICE" || fail "worker runs as $(ps -o user= -p "$PID")"
  [ "$(ps -o comm= -p "$PID" | xargs)" = "$NODE" ] && pass "worker executes the root-owned runtime" || fail "worker executes $(ps -o comm= -p "$PID")"
  # terminal closure: the worker's parent must be launchd (pid 1) and it must have no controlling terminal
  PP="$(ps -o ppid= -p "$PID" | xargs)"; TT="$(ps -o tty= -p "$PID" | xargs)"
  [ "$PP" = "1" ] && [ "$TT" = "??" ] && pass "worker is owned by launchd with no terminal (closing any terminal cannot stop it)" || fail "worker parent pid $PP, terminal $TT (must be 1 and ??)"
fi
DPID="$(pgrep -u _genesisdash -f dashboard/server.js | head -1)"
[ -n "$DPID" ] && { [ "$(ps -o comm= -p "$DPID" | xargs)" = "$NODE" ] && pass "dashboard executes the root-owned runtime" || fail "dashboard still executes $(ps -o comm= -p "$DPID") (uid-501-writable)"; }
for p in "$NODE" "$INSTALL/mcp/operator.js" "$INSTALL/config/founder-authority.pub.pem" "$INSTALL/bin/genesis-op"; do
  o="$(stat -f '%Su:%Sg %Lp' "$p" 2>/dev/null)"; case "$o" in root:wheel\ 644|root:wheel\ 755) pass "$p is $o";; *) fail "$p is ${o:-missing}";; esac; done
for d in "$BASE/state" "$BASE/secrets"; do o="$(stat -f '%Su %Lp' "$d" 2>/dev/null)"; [ "$o" = "$SERVICE 700" ] && pass "$d is $o" || fail "$d is ${o:-missing} (must be $SERVICE 700)"; done
if [ -r "$SNAP" ]; then
  AGE=$(( $(date +%s) - $(stat -f %m "$SNAP") ))
  [ "$AGE" -lt 180 ] && pass "snapshot written ${AGE}s ago" || fail "snapshot is ${AGE}s old (worker silent?)"
  ST="$("$NODE" -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(`${s.worker_status?.state} ${s.worker_status?.account??""} ${s.worker_status?.error??""}`)' "$SNAP")"
  printf '      worker status: %s\n' "$ST"
else fail "no readable snapshot at $SNAP"; fi
[ -s "$LOGS/operator.log" ] && pass "durable log $LOGS/operator.log ($(wc -l < "$LOGS/operator.log" | xargs) lines)" || fail "no log at $LOGS/operator.log"
[ -f /etc/newsyslog.d/genesis-operator.conf ] && pass "log rotation configured" || fail "no log rotation config"
if [ -f "$INSTALL/config/installed-commit" ]; then C="$(cat "$INSTALL/config/installed-commit")"; bad=0
  for f in mcp/operator.js mcp/mail.js scripts/operator.js scripts/founder-authorize.js scripts/gmail-connect.js; do
    [ "$(git -C "$(cd "$(dirname "$0")/../../.." && pwd)" show "$C:$f" 2>/dev/null | shasum -a 256 | cut -c1-64)" = "$(shasum -a 256 < "$INSTALL/$f" | cut -c1-64)" ] || { bad=1; fail "$INSTALL/$f differs from commit $C"; }; done
  [ $bad = 0 ] && pass "installed code matches commit $C"; else fail "no installed-commit record"; fi

MARK="$HOME/.genesis-operator-logout-check"
case "${1:-}" in
  --before-logout)
    [ -n "$PID" ] || { fail "no worker running to track across logout"; exit 1; }
    printf '%s %s\n' "$PID" "$(ps -o lstart= -p "$PID" | xargs)" > "$MARK" && pass "recorded worker pid $PID; now log out, log back in, run --after-logout" ;;
  --after-logout)
    [ -s "$MARK" ] || { fail "no record from --before-logout"; exit 1; }
    OLD="$(cut -d' ' -f1 "$MARK")"; OLDSTART="$(cut -d' ' -f2- "$MARK")"
    [ -n "$PID" ] && [ "$PID" = "$OLD" ] && [ "$(ps -o lstart= -p "$PID" | xargs)" = "$OLDSTART" ] \
      && pass "the same worker process (pid $PID, started $OLDSTART) kept running through the logout" \
      || fail "worker changed across the logout (before: pid $OLD; now: ${PID:-none}); it was restarted or stopped"
    rm -f "$MARK" ;;
  --after-reboot)
    BOOT="$(sysctl -n kern.boottime | sed 's/.*sec = \([0-9]*\).*/\1/')"
    [ -n "$PID" ] && START="$(date -j -f '%a %b %d %T %Y' "$(ps -o lstart= -p "$PID" | xargs)" +%s 2>/dev/null)" || START=0
    [ "$START" -ge "$BOOT" ] && pass "worker started automatically after the last boot ($(date -r "$BOOT"))" || fail "worker start time does not follow the last boot"
    who | grep -q console && printf '      note: a user is logged in at the console now; the daemon does not depend on it (it is a system LaunchDaemon)\n' ;;
  --crash-test)
    [ -n "$PID" ] || { fail "no worker to crash"; exit 1; }
    echo "== crash test: sudo kill -9 $PID (you will be asked for your password)"
    sudo kill -9 "$PID"; NEW=""
    for i in $(seq 1 90); do sleep 1; NEW="$(pgrep -u "$SERVICE" -f "$INSTALL/scripts/operator.js run" | head -1)"; [ -n "$NEW" ] && [ "$NEW" != "$PID" ] && break; done
    [ -n "$NEW" ] && [ "$NEW" != "$PID" ] && pass "launchd restarted the worker after SIGKILL in ${i}s (pid $PID -> $NEW)" || fail "worker not restarted within 90s" ;;
esac
echo; [ $fails -eq 0 ] && { echo "ALL CHECKS PASSED"; exit 0; } || { echo "$fails CHECK(S) FAILED"; exit 1; }
