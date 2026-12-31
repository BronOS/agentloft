#!/bin/sh
# Plays a maker's installer in the tests (ADR 0082): see README.md. Never a real one, never the internet.
#   install.sh <claude|codex> <stand-in-agent> <state folder> <recorded texts>
set -eu
agent=$1 stand_in=$2 state=$3 fixtures=$4
mode=$(cat "$HOME/.installer-mode" 2>/dev/null || echo ok)
bin=$HOME/.local/bin
# One that starts while another still runs says so, in .installer-overlap.
last=$(cat "$HOME/.installer-pid" 2>/dev/null || true)
if [ -n "$last" ] && kill -0 "$last" 2>/dev/null; then echo "$last" >> "$HOME/.installer-overlap"; fi
echo $$ > "$HOME/.installer-pid"
echo "stand-in installer: $agent ($mode)"
if [ "$mode" = stubborn ]; then
  trap '' HUP TERM INT
  echo 'it does not stop'
  while :; do sleep 0.1; done
fi
if [ "$mode" = wait ]; then
  while [ ! -e "$HOME/.installer-go" ]; do sleep 0.1; done
fi
case $mode in
  silent) exit 0 ;; # a pipe whose curl failed
  fails) echo "it did not work" >&2; exit 1 ;;
  killed) echo Killed >&2; exit 137 ;;
  lost) bin=$HOME/opt/tools ;;
esac
mkdir -p "$bin"
version=''
[ "$mode" != broken ] || version='exit 1'
[ "$mode" != slow ] || version='sleep 3'
[ "$mode" != replaced ] || version='[ -e "$HOME/.replaced" ] || { : > "$HOME/.replaced"; echo "# another file" >> "$0"; exit 1; }'
# Signed out until Enter is pressed on its sign-in screen; Codex keeps that in its home, as the real one does.
if [ "$agent" = claude ]; then
  kept='$HOME/.claude-signed-in' status='auth status' no='{"loggedIn": false}'
else
  kept='${CODEX_HOME:-$HOME/.codex}/auth.json' status='login status' no='Not logged in'
fi
cat > "$bin/$agent" <<PROGRAM
#!/bin/sh
kept="$kept"
case "\$*" in
  --version) $version ;;
  '$status') [ -e "\$kept" ] || { echo '$no'; exit 1; } ;;
  *--help* | 'debug models') ;;
  *) if [ ! -e "\$kept" ]; then
       printf 'Sign in at https://sign-in.example/SECRET-LINK\r\nthen press Enter: '
       read -r _
       echo signed-in > "\$kept"
     fi ;;
esac
exec '$stand_in' --as $agent --state '$state' --fixtures '$fixtures' "\$@"
PROGRAM
chmod 755 "$bin/$agent"
echo "installed: $bin/$agent"
