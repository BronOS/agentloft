#!/bin/sh
# Hand-written: the alternate screen entered after real content, so the normal screen behind it (its scrollback,
# colours, wrapped lines, cursor and scroll region) is compared while the alternate one is shown.
e=$(printf '\033')
i=1; while [ $i -le 40 ]; do printf '%s[3%dmnormal line %d%s[0m\n' "$e" $((i % 8)) $i "$e"; i=$((i + 1)); done
printf '%s\n' "$(printf 'w%.0s' $(seq 1 100))"
printf '%s[3;20r%s[22;5Hcursor here on the normal screen' "$e" "$e"
printf '%s[?45h%s[?1000h%s[?1016h' "$e" "$e" "$e"           # reverse wraparound, mouse with SGR pixels
printf '%s[?1049h%s[1;1H%s[44malternate screen%s[0m' "$e" "$e" "$e" "$e"
printf '%s[5;12r%s[8;1Hin the region\nnext\nnext' "$e" "$e"
printf '%s[12;1Hscrolled\n\n\n\nbelow' "$e"
