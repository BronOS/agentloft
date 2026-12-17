#!/bin/sh
# Types the steps of a file into one window with wtype, and only while that window has the keyboard: before each step
# Hyprland is asked which window is focused, and if it is not one of process PID's the run stops there, so it can
# never type into another window. Steps, one per line:
#   text <words>          typed as they are (any script: wtype sends the characters themselves)
#   chord <mods> <key>    e.g. "chord ctrl c" or "chord ctrl+shift t" (wtype -M ... -k ... -m ...)
#   dead <keysym> <key>   a dead key, then the key it composes with, e.g. "dead dead_acute e"
#   key <keysym>          one key, e.g. "key Escape"
# Usage: type-linux.sh PID STEPS-FILE
# Exit 0: every step typed; 3: the window lost the keyboard (stopped, the rest not typed); 2: bad usage.
set -eu
pid=${1:?usage: type-linux.sh PID STEPS-FILE}
steps=${2:?usage: type-linux.sh PID STEPS-FILE}
command -v wtype >/dev/null || { echo "wtype is not installed" >&2; exit 2; }
command -v hyprctl >/dev/null || { echo "only Hyprland can say which window is focused" >&2; exit 2; }

focused() {
  [ "$(hyprctl activewindow -j | jq -r '.pid // empty')" = "$pid" ]
}

n=0
while IFS= read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  n=$((n + 1))
  if ! focused; then
    echo "step $n: the window of process $pid does not have the keyboard: stopped, nothing more typed" >&2
    exit 3
  fi
  kind=${line%% *}
  rest=${line#* }
  case $kind in
    text) wtype -d 15 -- "$rest" ;;
    chord)
      mods=${rest%% *}
      key=${rest#* }
      set --
      for m in $(echo "$mods" | tr '+' ' '); do set -- "$@" -M "$m"; done
      set -- "$@" -k "$key"
      for m in $(echo "$mods" | tr '+' ' '); do set -- "$@" -m "$m"; done
      wtype "$@"
      ;;
    dead) wtype -k "${rest%% *}" -k "${rest#* }" ;;
    key) wtype -k "$rest" ;;
    *) echo "step $n: unknown step '$kind'" >&2; exit 2 ;;
  esac
  sleep 0.05
done < "$steps"
echo "typed $n steps" >&2
