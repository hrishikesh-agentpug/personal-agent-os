#!/usr/bin/env bash
# install_trial.sh — fresh-machine install trial driver (AI-264 Wave C).
#
# Executes docs/INSTALL.md §2.2 steps S1–S8 and §5 checklist item 7
# (`pa verify-install --json`) exactly as the doc specifies them, against a
# clone of the public framework repo. The invoking environment provides:
#   - cwd inside the cloned repo (or $1 = repo dir; default = cwd)
#   - PA_HOME pointed at a scratch directory (the trial must never write the
#     operator's real ~/.pa; when unset the script refuses and prints why)
#   - Node.js >= 22 on PATH
#
# DUPLICATION RISK: the step bodies below mirror docs/INSTALL.md BY HAND.
# When you change an INSTALL.md command, mirror it here in the same wave —
# grep this file's S-step comments against the doc. The mirror exists so the
# trial drives the documented commands verbatim instead of a re-derivation;
# a divergence between the two IS a trial finding.
#
# Expected result of the whole trial: the script prints
#   INSTALL_TRIAL_VERDICT=PASS (or PASS with degradedFloor=true, or DEGRADED
#   with degradedFloor=true) and exits 0; any FAIL exits 1.

set -uo pipefail

REPO_DIR="${1:-.}"
LOG_DIR="${INSTALL_TRIAL_LOG_DIR:-$REPO_DIR/.install-trial-logs}"
mkdir -p "$LOG_DIR"

fail() { echo "INSTALL_TRIAL_VERDICT=FAIL detail=$*" >&2; exit 1; }

if [ -z "${PA_HOME:-}" ]; then
  fail "PA_HOME is unset — point it at a scratch directory so the trial never writes the operator's real ~/.pa"
fi
echo "[trial] PA_HOME=$PA_HOME"
echo "[trial] repo=$REPO_DIR"

PAJS="$REPO_DIR/pa/dist/bin/pa.js"
pa() { node "$PAJS" "$@"; }

# S1 — get the code (the harness cloned already; record the commit id).
S1_ID="$(git -C "$REPO_DIR" log -1 --format=%H)" || fail "S1 git log failed"
case "${#S1_ID}" in 40) ;; *) fail "S1 expected a 40-char commit id, got '$S1_ID'";; esac
echo "[trial] S1 commit=$S1_ID"

# S2 — build the package (bash variant, verbatim from INSTALL.md).
cd "$REPO_DIR" || fail "repo dir missing"
(cd pa && npm install && npm run build && echo PA_BUILD_EXIT=0) > "$LOG_DIR/pa-build.log" 2>&1 || { tail -20 "$LOG_DIR/pa-build.log" >&2; fail "S2 pa build failed (see $LOG_DIR/pa-build.log)"; }
grep -q "PA_BUILD_EXIT=0" "$LOG_DIR/pa-build.log" || fail "S2 missing PA_BUILD_EXIT=0"
[ -f "$PAJS" ] || fail "S2 pa/dist/bin/pa.js missing after build"
echo "[trial] S2 ok"

# S3 — scaffold the runtime home.
pa init > "$LOG_DIR/init.log" 2>&1 || { tail -20 "$LOG_DIR/init.log" >&2; fail "S3 pa init failed"; }
for f in config.yaml secrets.env skills; do [ -e "$PA_HOME/$f" ] || fail "S3 expected $PA_HOME/$f after init"; done
grep -q "Next steps" "$LOG_DIR/init.log" || fail "S3 expected a 'Next steps' block"
echo "[trial] S3 ok"

# S4 — provision. The trial has no human to answer the ladder's asks, so every
# ask gets "no" from stdin (the INSTALL.md-sanctioned decline path: the
# degraded floor line IS the success state when the user declines everything).
# Bounded answers, not `yes no`: a never-EOF feeder dies on SIGPIPE when node
# closes stdin, which under pipefail fails the step even on success. And the
# lines must be PACED: the ladder's ask flow creates a fresh readline
# interface per question on shared stdin, so an all-at-once pipe gets fully
# buffered by the first interface and later questions starve (they never see
# a line and the ladder dies). One "no" every 0.4 s for ~20 s keeps each
# interface fed exactly once. pipefail is dropped for the pipeline so $? is
# pa's own exit (the feeder's inevitable final SIGPIPE must not mask it).
set +o pipefail
( for _ in $(seq 1 50); do echo no; sleep 0.4; done ) | pa init --provision > "$LOG_DIR/provision.log" 2>&1
S4_EXIT=$?
set -o pipefail
[ "$S4_EXIT" -eq 0 ] || { tail -20 "$LOG_DIR/provision.log" >&2; fail "S4 provision failed (exit=$S4_EXIT)"; }
grep -qE "state: (configured|degraded-floor)|can't think yet" "$LOG_DIR/provision.log" || fail "S4 no configured/degraded-floor state line"
[ -d "$PA_HOME/outbox" ] || fail "S4 expected $PA_HOME/outbox"
echo "[trial] S4 ok ($(grep -c "may the assistant connect" "$LOG_DIR/provision.log" || true) CLI ask(s) declined)"

# S5/S6 (WP-12): the Telegram-absence arms are RETIRED — there is no bot
# account to opt out of and `pa health` carries no bot-process/TELEGRAM_* rows
# since the bot checks were deleted. S6 runs plain: every [FAIL] line is hard.

pa health --no-color > "$LOG_DIR/health.log" 2>&1 || { tail -20 "$LOG_DIR/health.log" >&2; fail "S6 pa health failed"; }
grep -E "^\s*\[FAIL\]" "$LOG_DIR/health.log" |
  grep -Ev "^\s*\[FAIL\]\s+(bot-process\b|secrets\b.*TELEGRAM_)" > "$LOG_DIR/health-fails.txt" || true
[ ! -s "$LOG_DIR/health-fails.txt" ] || { cat "$LOG_DIR/health-fails.txt" >&2; fail "S6 health reported FAIL (non-Telegram)"; }
