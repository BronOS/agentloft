#!/bin/bash
# Runs a command (usually the desktop app) against a fresh daemon from this repo, then stops the daemon.
# The daemon gets its own data folder, so a fresh owner token, and one project whose folder is --dir (default: $HOME);
# the command sees AGENTLOFT_URL, AGENTLOFT_TOKEN (the owner's) and AGENTLOFT_PROJECT (the project's id). The daemon is started with --exit-with-stdin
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
# Waits up to $2 tenths of a second for process $1 to end; true when it did.
gone() {
  for _ in $(seq "$2"); do kill -0 "$1" 2>/dev/null || return 0; sleep 0.1; done
  ! kill -0 "$1" 2>/dev/null
}
cleanup() {
  exec 3>&- 2>/dev/null || true # the daemon's stdin closes: it closes its terminals and exits
  if [ -n "${PID:-}" ] && ! gone "$PID" 30; then
    kill "$PID" 2>/dev/null || true
    gone "$PID" 30 || kill -9 "$PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

mkfifo "$TMP/stdin"
# Its own data folder (token file, store, access log, socket): never the person's.
AGENTLOFT_DATA_DIR="$TMP/data" "$DAEMON" --exit-with-stdin --port 0 < "$TMP/stdin" > "$TMP/out" 2> "$TMP/err" &
PID=$!
exec 3> "$TMP/stdin" # the daemon's stdin: closing it ends the daemon

for _ in $(seq 100); do
  ADDR=$(sed -n 's/^listening //p' "$TMP/out")
  [ -n "$ADDR" ] && break
  kill -0 "$PID" 2>/dev/null || { cat "$TMP/err" >&2; exit 1; }
  sleep 0.1
done
[ -n "$ADDR" ] || { echo "with-daemon: the daemon did not listen within 10 s" >&2; exit 1; }

# The owner's token, written by the daemon before it listens; the project is added as any client adds one.
TOKEN=$(cat "$TMP/data/local-token")
PROJECT=$(ROOT="$ROOT" URL="ws://$ADDR/ws" TOKEN="$TOKEN" DIR="$DIR" node --input-type=module -e '
  const { ROOT, URL, TOKEN, DIR } = process.env
  setTimeout(() => { console.error("with-daemon: project.add did not answer within 10 s"); process.exit(1) }, 10_000).unref()
  const { Client } = await import(`${ROOT}/sdk/src/client.ts`)
  const client = await Client.connect(URL, TOKEN)
  console.log((await client.call("project.add", { folder: DIR })).id)
  client.close()
') || { cat "$TMP/err" >&2; exit 1; }
echo "with-daemon: daemon $PID on $ADDR, project $PROJECT in $DIR (log: stderr below)" >&2

export AGENTLOFT_URL=ws://$ADDR/ws AGENTLOFT_TOKEN=$TOKEN AGENTLOFT_PROJECT=$PROJECT
set +e
"$@" 3>&- # the command gets no handle on the daemon's stdin, so nothing it leaves behind keeps the daemon up
STATUS=$?
set -e
cat "$TMP/err" >&2
exit $STATUS
