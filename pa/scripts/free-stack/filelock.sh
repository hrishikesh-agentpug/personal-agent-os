# Cross-lane source-file lock for free-stack lanes.
# Incident (2026-10-28): two lanes interleaved partial edits into voice-inbox public/app.js
# after candidates died mid-edit. A brief declares the files it will edit, one
#   FILES: <path>
# line per file (rest of the line is the path, spaces allowed). lane.sh / lane-v2.sh source
# this file and hold one lock per declared file for the whole brief: a second lane waits
# (FILELOCKWAIT seconds) and then skips the brief instead of editing concurrently.
# Locks are mkdir-atomic under FILELOCKDIR, keyed by md5 of the path. Owner pid and a
# refreshable timestamp live inside the lock dir; a lock whose pid is dead or whose
# timestamp is older than FILELOCKSTALE seconds is stale and gets stolen.
# NOTE (deviation from the 2026-10-28 spec text, same session): FILELOCKS is kept
# newline-separated and consumed with quoted `read`, not word-split `for` -- lock paths
# contain spaces (a Windows install dir's name did), so the spec's `for d in $FILELOCKS` split
# every path at its space and release/touch silently missed the real lock dirs.
# POSIX port (P1-6, 2026-11-25): scratch state lives under the PA_HOME env default, never a
# hard-coded personal path; the same file still runs on Windows Git Bash (PA_HOME set there).
FILELOCKDIR="${LANE_FILELOCK_DIR:-${PA_HOME:-$HOME/.pa-work}/scratch/lane-file-locks}"
FILELOCKS="${FILELOCKS:-}"
FILELOCKWAIT="${FILELOCKWAIT:-1800}"
FILELOCKSTALE="${FILELOCKSTALE:-10800}"
mkdir -p "$FILELOCKDIR" 2>/dev/null || true

lockkey() { # md5 of the path, first 12 hex: md5sum (GNU/Git Bash), else BSD md5 -q
  if command -v md5sum >/dev/null 2>&1; then printf '%s' "$1" | md5sum | cut -c1-12
  else printf '%s' "$1" | md5 -q | cut -c1-12; fi
}

filelock_paths() { # $1 = brief name; prints each declared path, one per line
  [ -f "$BRIEFS/$1.md" ] || return 0
  sed -nE 's/^[Ff][Ii][Ll][Ee][Ss]:[[:space:]]*//p' "$BRIEFS/$1.md" \
    | sed -E 's/[[:space:]]+$//' | grep -v '^$' || true
}

acquire_file_locks() { # $1 = brief. On success holds $FILELOCKS; on failure sets $BLOCKING_FILE.
  FILELOCKS=""; BLOCKING_FILE=""
  local f key dir pid ts
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    key=$(lockkey "$f"); dir="$FILELOCKDIR/$key"
    if ! mkdir "$dir" 2>/dev/null; then
      pid=$(cat "$dir/pid" 2>/dev/null)
      if [ "$pid" = "$$" ]; then
        # self-reentrancy: our own hold from an earlier candidate of the same
        # brief (locks span the whole attempt loop) -- refresh, not theft.
        date +%s > "$dir/ts"
        FILELOCKS="$FILELOCKS$dir"$'
'
        continue
      fi
      ts=$(cat "$dir/ts" 2>/dev/null); ts="${ts:-0}"
      if { [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; } || [ $(( $(date +%s) - ts )) -gt "$FILELOCKSTALE" ]; then
        mv "$dir" "$dir.stale.$$" 2>/dev/null && rm -rf "$dir.stale.$$"
      fi
      if ! mkdir "$dir" 2>/dev/null; then BLOCKING_FILE="$f"; release_file_locks; return 1; fi
    fi
    echo $$ > "$dir/pid"; date +%s > "$dir/ts"
    printf '%s\n' "$f" > "$dir/path"; printf '%s\n' "$1" > "$dir/brief"
    FILELOCKS="$FILELOCKS$dir"$'\n'
  done < <(filelock_paths "$1")
  return 0
}

touch_file_locks() { # refresh liveness so a working lane is never stolen
  local d
  while IFS= read -r d; do [ -n "$d" ] || continue; [ -d "$d" ] && { date +%s > "$d/ts"; echo $$ > "$d/pid"; }; done < <(printf '%s' "$FILELOCKS")
  return 0
}

release_file_locks() {
  local d
  while IFS= read -r d; do [ -n "$d" ] || continue; rm -rf "$d"; done < <(printf '%s' "$FILELOCKS")
  FILELOCKS=""; return 0
}

# Named single-holder lock (2026-11-09) for short read-modify-write sections of a SHARED file
# (lane-register.sh -> ~/.pa/lane-launches.json). Same mkdir-atomic primitive and stale rule as
# the per-file locks above (dead owner pid, or a stamp older than 60 s, is stolen), keyed by name.
# named_lock_acquire <name> [max-wait-secs=10]: 0 = held (release with named_lock_release), 1 = timed out.
named_lock_acquire() {
  local dir="$FILELOCKDIR/named-$(lockkey "$1")" waited=0 pid ts
  NAMED_LOCK_DIR=""
  while ! mkdir "$dir" 2>/dev/null; do
    pid=$(cat "$dir/pid" 2>/dev/null)
    if [ -z "$pid" ]; then sleep 1; pid=$(cat "$dir/pid" 2>/dev/null); fi  # owner may not have stamped yet
    ts=$(cat "$dir/ts" 2>/dev/null); ts="${ts:-0}"
    if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null || [ $(( $(date +%s) - ts )) -gt 60 ]; then
      mv "$dir" "$dir.stale.$$" 2>/dev/null && rm -rf "$dir.stale.$$"
      continue
    fi
    [ "$waited" -ge "${2:-10}" ] && return 1
    sleep 1; waited=$((waited + 1))
  done
  echo $$ > "$dir/pid"; date +%s > "$dir/ts"
  NAMED_LOCK_DIR="$dir"; return 0
}

named_lock_release() {
  [ -n "${NAMED_LOCK_DIR:-}" ] && [ "$(cat "$NAMED_LOCK_DIR/pid" 2>/dev/null)" = "$$" ] && rm -rf "$NAMED_LOCK_DIR"
  NAMED_LOCK_DIR=""; return 0
}
