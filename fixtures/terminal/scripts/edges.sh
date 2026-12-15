#!/bin/sh
# Hand-written: places where a grid and xterm.js part ways, each left so cuts land on it.
e=$(printf '\033')
printf 'before the alternate screens\n'
# Each screen has its own scroll region: one set on the alternate screen must not scroll the normal one.
printf '%s[?1049h%s[5;10r%s[6;1Hin the region of the alternate screen\n' "$e" "$e" "$e"
printf '%s[?1049l' "$e"
i=1; while [ $i -le 30 ]; do printf 'normal line %d after the alternate screen\n' $i; i=$((i + 1)); done
# ?47 and ?1047 switch screens as ?1049 does, without saving the cursor.
printf '%s[?47hon the plain alternate screen\n%s[?47lback from ?47\n' "$e" "$e"
printf '%s[?1047hon the clearing alternate screen\n%s[?1047lback from ?1047\n' "$e" "$e"
# Bytes that are not UTF-8 show nothing.
printf 'a\377b\303c\342\202d\300\257e\n'
# DECRC after the screen scrolled: the cursor comes back to the same row of the screen.
printf '%s[20;7H%s7' "$e" "$e"
printf '%s[24;1H\n\n\n' "$e"
printf '%s8restored after a scroll\n' "$e"
# REP repeats the character before it.
printf 'x%s[5by\n' "$e"
# Custom tab stops, left set.
printf '%s[3g%s[5G%sH%s[17G%sH%s[30G%sH\r' "$e" "$e" "$e" "$e" "$e" "$e" "$e"
printf 'a\tb\tc\td\n'
printf '1\t2\t3\n'
