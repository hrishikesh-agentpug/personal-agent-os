#!/bin/sh
# pa bus receiver — the forced-command target for cross-machine bus delivery
# (AI-2 U-B2, SPEC §11.4 row 2). ONE file, copied to BOTH machines; the
# operator pins it as the ONLY permitted command on each machine's dedicated
# bus key (⚑D13, forced command — no broad shell).
#
# Contract: reads ONE message on stdin and lands it in the spool ATOMICALLY —
#   spool/<msg-id>.tmp  →  rename  →  spool/<msg-id>
# so the final name never holds a partial file. The client's original ssh
# command ($SSH_ORIGINAL_COMMAND — the forced command replaces whatever the
# client asked for, but keeps it in this variable) is
#   bus-<12 hex> <declared byte count>
# validated in full before anything is written; anything else refuses, so the
# forced command can never write outside the spool. The declared count is the
# READ BOUND: the receiver reads EXACTLY that many bytes and never waits for
# stdin EOF — Windows OpenSSH does not propagate a client-side EOF as a
# channel EOF, so the original EOF-terminated read (`cat`) blocked forever on
# W->M sends until the sender's timeout killed the session (found live in the
# fix11/run11 probes; fix12). A connection that dies mid-message delivers
# FEWER bytes than declared: refused (exit 6), temp file removed — the final
# name is only ever created by the rename of exactly DECLARED bytes (the
# U-B2 verifier's interrupted-delivery hunt). An over-long stream is
# truncated at the declaration: the declaration is authoritative, because the
# only real sender (buildSshArgv in pa/src/lib/bus-deliver.ts) declares the
# exact Buffer.byteLength.
#
# The spool directory is ARGUMENT 1, pinned in the key's forced command
# (`command="/bin/sh <receiver> <spool dir>"`): the connecting peer controls
# neither the receiver nor the directory, and the receiver writes only below
# that argument. The environment is never consulted for it (the old spool
# environment variable is no longer read). A declared size over the 65536-byte wire cap refuses before
# anything is written (exit 7).
#
# Exit codes: 0 delivered; 3 no spool directory argument; 4 bad command shape;
# 5 empty message on stdin; 6 byte count differs from the declared count;
# 7 declared size over the 65536-byte cap.
set -eu

SPOOL="${1:-}"
if [ -z "$SPOOL" ]; then
  echo "bus-receiver: no spool directory argument — refusing" >&2
  exit 3
fi

CMD="${SSH_ORIGINAL_COMMAND:-}"
# grep matches per LINE: a command with a newline would pass on its first
# line and carry the rest into MSG_ID/DECLARED, so a newline refuses first.
NL='
'
case "$CMD" in *"$NL"*) CMD='' ;; esac
if ! printf '%s' "$CMD" | grep -Eq '^bus-[0-9a-f]{12} [0-9]{1,10}$'; then
  echo "bus-receiver: refusing command (expected \"bus-<12 hex> <byte count>\")" >&2
  exit 4
fi
MSG_ID=$(printf '%s' "$CMD" | cut -d ' ' -f 1)
DECLARED=$(printf '%s' "$CMD" | cut -d ' ' -f 2)

# The declared size is the wire cap (BUS_XM_MAX_BYTES): refuse before any write.
if [ "$DECLARED" -gt 65536 ]; then
  echo "bus-receiver: declared size over the 65536-byte cap — refusing" >&2
  exit 7
fi

# A zero declaration denies any bytes: refuse with the empty-message code
# before touching the spool. fix12: BSD head rejects `head -c 0` outright
# ("illegal byte count", exit 1) while GNU head reads nothing, so without
# this guard the two machines this ONE file is copied to would diverge on
# the same input. Unreachable from the real sender (the queue layer refuses
# empty bodies) — defensive only.
if [ "$DECLARED" -eq 0 ]; then
  echo "bus-receiver: empty message on stdin — refusing" >&2
  exit 5
fi

mkdir -p "$SPOOL"
TMP="$SPOOL/$MSG_ID.tmp"
FINAL="$SPOOL/$MSG_ID"

cleanup() { rm -f "$TMP"; }
trap cleanup EXIT HUP INT TERM

# Bounded read (fix12): stop at the declared count — never wait for stdin EOF
# (Windows OpenSSH never half-closes the channel). Short → exit 6 below;
# over-long → truncated at DECLARED (the declaration is authoritative).
head -c "$DECLARED" > "$TMP"

# An empty stdin is a failed delivery, never a zero-byte spool entry.
if [ ! -s "$TMP" ]; then
  echo "bus-receiver: empty message on stdin — refusing" >&2
  exit 5
fi

# A byte count that differs from the declaration is a connection that died
# mid-message (short) or a corrupt stream (long): refuse, never rename.
ACTUAL=$(wc -c < "$TMP" | tr -d ' ')
if [ "$ACTUAL" -ne "$DECLARED" ]; then
  echo "bus-receiver: received $ACTUAL bytes, declared $DECLARED — refusing partial delivery" >&2
  exit 6
fi

mv -f "$TMP" "$FINAL"
