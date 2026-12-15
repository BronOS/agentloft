#!/bin/bash
# Runs a command (usually the desktop app) against a fresh daemon from this repo, then stops the daemon.
# The daemon gets a one-off owner token and one project, `desktop`, whose folder is --dir (default: $HOME); the
# command sees AGENTLOFT_URL, AGENTLOFT_TOKEN and AGENTLOFT_PROJECT. The daemon is started with --exit-with-stdin
# and its stdin is held by this script, so it ends (closing its terminals) when the command does, or when this
# script dies.
#
# Usage: desktop/scripts/with-daemon.sh [--dir FOLDER] [--release] -- COMMAND [ARGS...]
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DIR=$HOME
PROFILE=debug
while [ $# -gt 0 ]; do
  case $1 in
    --dir) DIR=$2; shift 2 ;;
    --release) PROFILE=release; shift ;;
    --) shift; break ;;
    *) echo "with-daemon: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ $# -gt 0 ] || { echo "with-daemon: no command" >&2; exit 2; }
DIR=$(cd "$DIR" && pwd)

if [ $PROFILE = release ]; then
  cargo build -q --release -p agentloft-daemon --manifest-path "$ROOT/Cargo.toml"
else
  cargo build -q -p agentloft-daemon --manifest-path "$ROOT/Cargo.toml"
fi
DAEMON=$ROOT/target/$PROFILE/agentloft-daemon

TMP=$(mktemp -d)
cleanup() {
  exec 3>&- 2>/dev/null || true
  [ -n "${PID:-}" ] && for _ in $(seq 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
  [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

TOKEN=$(openssl rand -hex 16)
printf '{"tokens":{"%s":{"kind":"owner"}},"projects":{"desktop":{"name":"desktop","dir":"%s"}}}\n' "$TOKEN" "$DIR" \
  > "$TMP/principals.json"
mkfifo "$TMP/stdin"
"$DAEMON" --principals "$TMP/principals.json" --exit-with-stdin < "$TMP/stdin" > "$TMP/out" 2> "$TMP/err" &
PID=$!
exec 3> "$TMP/stdin" # the daemon's stdin: closing it ends the daemon

for _ in $(seq 100); do
  ADDR=$(sed -n 's/^listening //p' "$TMP/out")
  [ -n "$ADDR" ] && break
  kill -0 "$PID" 2>/dev/null || { cat "$TMP/err" >&2; exit 1; }
  sleep 0.1
done
[ -n "$ADDR" ] || { echo "with-daemon: the daemon did not listen within 10 s" >&2; exit 1; }
echo "with-daemon: daemon $PID on $ADDR, project folder $DIR (log: stderr below)" >&2

export AGENTLOFT_URL=ws://$ADDR AGENTLOFT_TOKEN=$TOKEN AGENTLOFT_PROJECT=desktop
set +e
"$@"
STATUS=$?
set -e
cat "$TMP/err" >&2
exit $STATUS
