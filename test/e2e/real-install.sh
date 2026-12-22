#!/bin/sh
# Runs scripts/install.sh for real: the latest GitHub release, installed into a
# fresh temporary HOME, then `ethos --version` from that install.
# Used by .github/workflows/install-script.yml; works the same on a laptop:
#   sh test/e2e/real-install.sh
set -eu

REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
API_URL="https://api.github.com/repos/trust-ethos/ethos-cli/releases/latest"
MAX_ATTEMPTS=5
PAUSE_SECONDS=${REAL_INSTALL_PAUSE_SECONDS:-60}

TEST_HOME=$(mktemp -d)
LOG="$TEST_HOME/install.log"
ETHOS_DIR="$TEST_HOME/.ethos"
trap 'rm -rf "$TEST_HOME"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# HTTP status GitHub's API gives right now, with whichever client install.sh would use.
api_status() {
  if command -v curl >/dev/null 2>&1; then
    curl -s -o /dev/null -w '%{http_code}' "$API_URL" 2>/dev/null || true
  else
    wget -S -O /dev/null "$API_URL" 2>&1 | sed -n 's/^ *HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*$/\1/p' | tail -1
  fi
}

# Nothing at the top level of ~/.ethos but the agreed names.
check_top_level() {
  for entry in $(ls -A "$ETHOS_DIR"); do
    case "$entry" in
      current|bin|versions|updates|cache) ;;
      *) fail "unexpected entry at the top level of ~/.ethos $1: $entry" ;;
    esac
  done
}

# Runners share GitHub's unauthenticated API limit. Only that refusal (403 or
# 429 from the API) is tried again. Every other failure, a SHA-256 mismatch
# above all, fails at once with install.sh's own output.
attempt=1
while :; do
  if HOME="$TEST_HOME" SHELL=/bin/sh ETHOS_SKIP_UPDATE_CHECK=1 sh "$REPO_ROOT/scripts/install.sh" > "$LOG" 2>&1; then
    cat "$LOG"
    break
  fi

  cat "$LOG"
  if ! grep -q 'Could not determine latest version' "$LOG"; then
    fail "install.sh failed, and not because GitHub's API refused the request. Not tried again."
  fi

  status=$(api_status)
  case "$status" in
    403|429) ;;
    *) fail "install.sh could not read the latest release and GitHub's API answers '${status}', which is not a rate limit. Not tried again." ;;
  esac

  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    fail "GitHub's API still refused the request (HTTP $status) after $MAX_ATTEMPTS attempts."
  fi

  echo "GitHub's API refused the request (HTTP $status) on attempt $attempt of $MAX_ATTEMPTS. Trying again in ${PAUSE_SECONDS}s."
  attempt=$((attempt + 1))
  sleep "$PAUSE_SECONDS"
done

grep -q 'Verified SHA-256 [0-9a-f]\{64\}' "$LOG" || fail "install.sh did not print 'Verified SHA-256 <digest>'"

check_top_level "after install.sh"
LEFTOVERS=$(ls -A "$ETHOS_DIR/updates")
[ -z "$LEFTOVERS" ] || fail "install.sh left temporary files in ~/.ethos/updates: $LEFTOVERS"

TAG=$(basename "$(readlink "$ETHOS_DIR/current")")
[ -d "$ETHOS_DIR/versions/$TAG" ] || fail "~/.ethos/current does not point at a folder in ~/.ethos/versions"

VERSION_OUTPUT=$(HOME="$TEST_HOME" ETHOS_SKIP_UPDATE_CHECK=1 "$ETHOS_DIR/bin/ethos" --version) || fail "ethos --version did not run"
echo "$VERSION_OUTPUT"
case "$VERSION_OUTPUT" in
  *"${TAG#v}"*) ;;
  *) fail "ethos --version does not report $TAG" ;;
esac

check_top_level "after ethos --version"

echo "OK: install.sh installed $TAG, verified its SHA-256, and ethos --version runs."
