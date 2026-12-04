#!/bin/sh
# pa bus hook launcher — the only bus entry in user-level Claude settings.
# sh "$HOME/.claude/hooks/pa-hook.sh" <script> <Event>
# Exits 0 silently whenever anything is missing: never breaks a session.
case "$1" in
  bus-session-start.py|bus-inject-claude.py|bus-watch-claude.py) ;;
  *) exit 0 ;;
esac
if [ -n "${PA_HOME:-}" ]; then
  home=$(printf '%s' "$PA_HOME" | tr '\\' '/')
else
  # ~/.pa-home: one line, the absolute install home (written by the installer).
  home=""
  if [ -r "$HOME/.pa-home" ]; then
    home=$(head -n 1 "$HOME/.pa-home" | tr -d '\r' | tr '\\' '/')
  fi
  [ -n "$home" ] || home="$HOME/.pa"
fi
rec="$home/bus/hooks-dir"
[ -r "$rec" ] || exit 0
dir=$(head -n 1 "$rec" | tr -d '\r')
[ -n "$dir" ] && [ -f "$dir/$1" ] || exit 0
py="${PYTHON:-}"
if [ -z "$py" ]; then
  if command -v python3 >/dev/null 2>&1; then py=python3
  elif command -v python >/dev/null 2>&1; then py=python
  else exit 0; fi
fi
PA_HOOK_EVENT="${2:-}"; export PA_HOOK_EVENT
exec "$py" "$dir/$1"
