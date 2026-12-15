#!/bin/sh
# More than 1,000 lines of scrollback, with wrapped and coloured lines among them.
i=1
while [ $i -le 1300 ]; do
  case $((i % 7)) in
    0) printf '\033[3%dmline %d in colour\033[0m\n' $((i % 8)) $i ;;
    3) printf 'line %d is long enough to wrap: %s\n' $i "$(printf '%0120d' $i)" ;;
    *) printf 'line %d\n' $i ;;
  esac
  i=$((i + 1))
done
