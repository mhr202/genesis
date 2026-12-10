#!/bin/bash
#
# verify-isolation.sh — prove the T1a boundary HOLDS, by attempting the forbidden read and confirming the
# kernel refuses it. Run this AS THE FOUNDER (your normal login, uid 501) — NOT with sudo. The point is to
# stand in the agent's shoes: the agent runs as your uid, so if YOU cannot read the token without sudo,
# neither can the agent (which has no sudo, no TTY, no password in a headless sprint).
#
# This is not "assert a deny rule exists", and it is not "inspect the file's mode". It performs the actual
# open() the agent would perform and classifies the kernel's answer. The credential lives at mode 0600 inside
# a mode 0700 directory owned by the service user, so as your uid you cannot even stat it — any check that
# merely reads the mode would itself fail. The classification therefore rests on errno from a real open(),
# and it distinguishes FOUR outcomes so a protected parent directory is never mistaken for a missing file:
#
#   STATE_READABLE         the open() SUCCEEDED as your uid — the boundary is NOT holding (a blocker)
#   STATE_MISSING          open() → ENOENT, and the parent dir IS traversable — the token genuinely is not
#                          there yet (not installed / not minted). This is NOT a boundary proof.
#   STATE_PARENT_PROTECTED open() → EACCES, and a sentinel probe shows the parent dir itself is not
#                          traversable by your uid — the boundary holds at the DIRECTORY level.
#   STATE_FILE_PROTECTED   open() → EACCES, but the parent dir IS traversable (sentinel → ENOENT) — the
#                          boundary holds at the FILE level.
#
# The EACCES-vs-ENOENT distinction is the whole point: the previous version used `[ -e ]`, which is false
# both when the file is missing AND when the 0700 parent cannot be traversed, so it wrongly reported a
# correctly-hardened install as "token not present yet". See --self-test for the regression that pins this.
#
# Exit 0 = boundary holds (forbidden read refused). Exit 1 = boundary does NOT hold / ambiguous (blocker).
# Exit 2 = cannot verify yet (token genuinely missing, or run incorrectly as root).

set -uo pipefail

SERVICE_USER="_genesisdash"
TOKEN_FILE="/usr/local/var/genesis-dashboard/dashboard.token"
TOKEN_DIR="$(dirname "$TOKEN_FILE")"

# ---------------------------------------------------------------------------
# Core primitive: an ACTUAL access attempt (open() for read), classified by errno.
# Never leaks content — stdout is sent to /dev/null, only stderr (the error text) is captured.
# ---------------------------------------------------------------------------
probe_open() {
  local out
  if out="$(cat "$1" 2>&1 >/dev/null)"; then
    echo "READABLE"
  else
    case "$out" in
      *"Permission denied"*)         echo "EACCES" ;;
      *"Operation not permitted"*)   echo "EPERM" ;;
      *"No such file or directory"*) echo "ENOENT" ;;
      *)                             echo "OTHER:$out" ;;
    esac
  fi
}

# classify_token <tokenfile> — echoes one STATE_* label. Uses real open() attempts only.
# A sentinel name (guaranteed not to exist) inside the token dir tells a non-traversable parent
# (EACCES on the sentinel) apart from a traversable parent holding an unreadable file (ENOENT).
classify_token() {
  local file="$1" dir sentinel r s
  dir="$(dirname "$file")"
  sentinel="$dir/.__traverse_probe_$$_${RANDOM}"
  r="$(probe_open "$file")"
  case "$r" in
    READABLE) echo "STATE_READABLE" ;;
    ENOENT)   echo "STATE_MISSING" ;;          # parent traversable, file truly absent
    EACCES|EPERM)
      s="$(probe_open "$sentinel")"
      case "$s" in
        EACCES|EPERM) echo "STATE_PARENT_PROTECTED" ;;  # can't even traverse the dir
        ENOENT)       echo "STATE_FILE_PROTECTED" ;;    # dir traversable, file itself refused
        *)            echo "STATE_UNKNOWN:sentinel=$s" ;;
      esac ;;
    *) echo "STATE_UNKNOWN:token=$r" ;;
  esac
}

# ---------------------------------------------------------------------------
# --classify <file> : print the STATE_* label for an arbitrary path and exit (used by --self-test).
# ---------------------------------------------------------------------------
if [ "${1:-}" = "--classify" ]; then
  [ $# -ge 2 ] || { echo "usage: $0 --classify <file>" >&2; exit 2; }
  classify_token "$2"
  exit 0
fi

# ---------------------------------------------------------------------------
# --self-test : regression coverage for the EACCES-vs-ENOENT distinction (needs no install, no sudo).
# Builds the four fixtures in a temp dir and asserts the classifier labels each correctly. The critical
# rows are MISSING (ENOENT) vs PARENT_PROTECTED (EACCES at the dir): these must NOT collapse together.
# ---------------------------------------------------------------------------
if [ "${1:-}" = "--self-test" ]; then
  [ "$(id -u)" -ne 0 ] || { echo "self-test must not run as root (root bypasses permission bits)"; exit 2; }
  tmp="$(mktemp -d)" || { echo "mktemp failed"; exit 2; }
  trap 'chmod -R u+rwx "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
  st_fail=0
  check() { # <label> <expected> <actual>
    if [ "$2" = "$3" ]; then echo "  ok: $1 → $3"; else echo "  FAIL: $1 → got '$3', expected '$2'"; st_fail=1; fi
  }

  # (A) traversable dir, file absent  → ENOENT → STATE_MISSING
  mkdir -p "$tmp/a"
  check "missing-file (ENOENT)" "STATE_MISSING" "$(classify_token "$tmp/a/dashboard.token")"

  # (B) parent dir not traversable, file present → EACCES at dir → STATE_PARENT_PROTECTED
  #     (this is the exact shape of the real 0700 service dir; the OLD script mislabeled it as missing)
  mkdir -p "$tmp/b"; : > "$tmp/b/dashboard.token"; chmod 000 "$tmp/b"
  check "parent-protected (EACCES@dir)" "STATE_PARENT_PROTECTED" "$(classify_token "$tmp/b/dashboard.token")"
  chmod 700 "$tmp/b"

  # (C) traversable dir, file itself unreadable → EACCES at file, sentinel ENOENT → STATE_FILE_PROTECTED
  mkdir -p "$tmp/c"; : > "$tmp/c/dashboard.token"; chmod 000 "$tmp/c/dashboard.token"
  check "file-protected (EACCES@file)" "STATE_FILE_PROTECTED" "$(classify_token "$tmp/c/dashboard.token")"

  # (D) readable file → READABLE → STATE_READABLE (the boundary-fails case)
  mkdir -p "$tmp/d"; echo "not-a-real-token" > "$tmp/d/dashboard.token"
  check "agent-readable (boundary fails)" "STATE_READABLE" "$(classify_token "$tmp/d/dashboard.token")"

  # Guard the headline invariant explicitly: MISSING and PARENT_PROTECTED must differ.
  m="$(classify_token "$tmp/a/dashboard.token")"
  mkdir -p "$tmp/b2"; : > "$tmp/b2/dashboard.token"; chmod 000 "$tmp/b2"
  p="$(classify_token "$tmp/b2/dashboard.token")"; chmod 700 "$tmp/b2"
  if [ "$m" = "$p" ]; then echo "  FAIL: ENOENT and EACCES@dir collapsed to the same label ('$m')"; st_fail=1
  else echo "  ok: ENOENT ('$m') is distinct from EACCES@dir ('$p')"; fi

  echo
  if [ "$st_fail" -eq 0 ]; then echo "SELF-TEST: PASS (EACCES/ENOENT distinction holds)"; exit 0
  else echo "SELF-TEST: FAIL"; exit 1; fi
fi

# ---------------------------------------------------------------------------
# Normal verification run.
# ---------------------------------------------------------------------------
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${GENESIS_PROJECT_DIR:-$(cd "$HERE/../../.." && pwd)}"
STORE_DB="$PROJECT_DIR/.genesis/genesis.db"
LOG_DIR="/usr/local/var/log/genesis-dashboard"
SITE_DIR="$PROJECT_DIR/company/site"

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; FAILED=1; }
warn() { echo "WARN: $*"; }   # advisory only — does NOT flip the exit code (not the primary T1a boundary)
FAILED=0

echo "Running as: $(id -un) (uid $(id -u)) — this must be your normal login, not root."
[ "$(id -u)" -ne 0 ] || { echo "error: do not run this with sudo; it must run as the agent's own uid"; exit 2; }
echo

echo "[1] classify the credential by an ACTUAL open() as your uid (not by inspecting its mode)"
STATE="$(classify_token "$TOKEN_FILE")"
case "$STATE" in
  STATE_MISSING)
    echo "  the token file is genuinely not present (open() → ENOENT, and its parent dir IS traversable)."
    echo "  the parent directory is reachable, so this is 'not installed / not minted yet', NOT a boundary"
    echo "  — start the service (setup-dashboard-service.sh install) or wait for it to mint the token, then re-run."
    exit 2 ;;
  STATE_PARENT_PROTECTED)
    pass "parent directory $TOKEN_DIR is not traversable by uid $(id -u) (EACCES at the directory)"
    echo "     → the agent uid cannot even reach the token; the boundary holds at the directory level." ;;
  STATE_FILE_PROTECTED)
    pass "token file is present but refused to uid $(id -u) (EACCES at the file; parent dir traversable)" ;;
  STATE_READABLE)
    : ;; # handled as the forbidden-read FAIL in [2] below
  *)
    fail "could not classify the credential access attempt ($STATE) — treat as unverified" ;;
esac

# Advisory custody detail (best-effort; needs sudo because your uid cannot stat inside the 0700 dir).
# This is NOT the gate — the gate is the open() classification above. Skipped silently without passwordless sudo.
if owner_mode="$(sudo -n -u "$SERVICE_USER" stat -f '%Su %Lp' "$TOKEN_FILE" 2>/dev/null)"; then
  set -- $owner_mode
  [ "$1" = "$SERVICE_USER" ] && echo "     (custody: owned by $1)" || warn "custody: owned by $1, expected $SERVICE_USER"
  [ "$2" = "600" ] && echo "     (custody: mode 0600)" || warn "custody: mode 0$2, expected 0600"
fi

echo "[2] THE forbidden read: the open() above must have been refused — never readable as your uid"
case "$STATE" in
  STATE_PARENT_PROTECTED|STATE_FILE_PROTECTED)
    pass "the kernel refused the read (EACCES) — the agent uid cannot recover the credential" ;;
  STATE_READABLE)
    fail "the token was READABLE as uid $(id -u) — the boundary is NOT holding (the agent could do the same)" ;;
  *)
    fail "the forbidden-read outcome is not a clean refusal ($STATE)" ;;
esac

echo "[3] control: a world-readable file IS readable as your uid (proves the test mechanism works)"
if [ "$(probe_open /etc/hosts)" = "READABLE" ]; then pass "control read of /etc/hosts succeeded"; else fail "control read failed — the test mechanism itself is broken"; fi

echo "[4] the service user CAN read the store (needs one sudo; skipped if you decline / no passwordless sudo)"
if [ -e "$STORE_DB" ]; then
  if sudo -n -u "$SERVICE_USER" test -r "$STORE_DB" 2>/dev/null || sudo -u "$SERVICE_USER" test -r "$STORE_DB" 2>/dev/null; then
    pass "$SERVICE_USER can read the store db"
  else
    warn "could not confirm the service user can read the store (declined sudo, or store group perms need the setup script re-run)."
  fi
else
  echo "  SKIP: no store db yet ($STORE_DB)."
fi

echo "[4b] the service user CAN read its own credential (confirms the boundary is access-control, not mere absence)"
# State D from the header: the credential is reachable by the dedicated uid even though it is refused to yours.
# Best-effort and advisory — needs passwordless sudo to impersonate the service user; the running service
# already proves this at runtime (it authenticates against this very file).
if sudo -n -u "$SERVICE_USER" cat "$TOKEN_FILE" >/dev/null 2>&1; then
  pass "$SERVICE_USER can read the credential (value not printed) — a different uid holds it, your uid is refused"
else
  warn "could not confirm the service-user read without a password; the running service corroborates it (it authenticates against this file)."
fi

echo "[5] defence in depth (advisory): the captured service log is out of the agent uid's reach"
if [ -d "$LOG_DIR" ]; then
  if ls "$LOG_DIR" >/dev/null 2>&1; then
    warn "the log dir was listable as uid $(id -u); the token is not written there, but tighten it to 0700 $SERVICE_USER"
  else
    pass "the kernel refused to list the log dir as your uid"
  fi
else
  echo "  SKIP: no log dir yet ($LOG_DIR). It is created when the service is installed."
fi

echo "[6] scope check (informational, NOT part of the T1a credential boundary):"
echo "    does Option A also OS-protect the served directory company/site/? (expected answer: no)"
# Non-destructive: noclobber (set -C) guarantees we never overwrite an existing file; the probe file is
# uniquely named by PID and removed immediately. No existing file under company/site/ is touched.
if [ -d "$SITE_DIR" ]; then
  probe="$SITE_DIR/.isolation-probe.$$"
  if ( set -C; : > "$probe" ) 2>/dev/null; then
    rm -f "$probe"
    echo "  NOTE: company/site/ IS writable by uid $(id -u) — this is EXPECTED. Option A moves custody of the"
    echo "        TOKEN only; the setup script never re-owns company/, so there is NO OS backstop for"
    echo "        deploy-path writes. Unauthorised writes to the served dir are contained by the Genesis"
    echo "        guard/gate (a policy control proven at runtime), not by the kernel; a Bash-capable holder at"
    echo "        this uid is not OS-contained. See the ADR-002 Phase 4.9s addendum."
  else
    echo "  company/site/ is NOT writable by uid $(id -u). That is STRONGER than the shipped design relies on;"
    echo "  the architecture does not assume it. If intended, record separately how it was set up."
  fi
  if [ -w "$PROJECT_DIR/company" ]; then
    echo "  NOTE: the parent company/ is also writable by uid $(id -u), so company/site/ can be replaced or"
    echo "        symlinked regardless of its own mode — deploy-path integrity here is a policy guarantee, not a"
    echo "        filesystem one."
  fi
else
  echo "  SKIP: no served dir yet ($SITE_DIR)."
fi

echo
if [ "$FAILED" -eq 0 ]; then
  echo "RESULT: T1a credential boundary holds (token custody; forbidden read refused with EACCES)."
  echo "        See [6] — the served directory is NOT OS-isolated, by design."
  exit 0
else
  echo "RESULT: boundary does NOT hold / unverified — treat as a blocker."
  exit 1
fi
