#!/bin/sh
# Hand-written: the modes and state a snapshot must carry, each left set at some point so cuts land on them.
e=$(printf '\033')
printf 'line one\nline two\n'
printf '%s[?1h%s=' "$e" "$e"                      # application cursor keys and keypad
printf '%s[?1002h%s[?1006h%s[?1004h%s[?2004h' "$e" "$e" "$e" "$e"  # mouse drag, SGR encoding, focus, bracketed paste
printf '%s[3;10r' "$e"                             # scroll region rows 3-10
printf '%s[10;1H' "$e"
i=1; while [ $i -le 15 ]; do printf 'scrolled in the region %d\n' $i; i=$((i + 1)); done
printf '%s[?6h%s[1;1Horigin row 1%s[?6l' "$e" "$e" "$e"   # origin mode: row 1 is the region's top
printf '%s[r' "$e"
printf '%s[12;5H%s[4hINSERTED%s[4l' "$e" "$e" "$e"        # insert mode
printf '%s(0%s[14;1Hlqqqqk\nx    x\nmqqqqj%s(B\n' "$e" "$e" "$e" # DEC line drawing in G0
printf '%s)0\016lqk\017 shifted\n' "$e"                       # G1 = line drawing, SO/SI
printf '%s[20;3H%s7%s[1;32msaved%s[0m%s[22;1H' "$e" "$e" "$e" "$e" "$e" # DECSC
printf '%s8restored at the saved cursor' "$e"
printf '%s[?25l%s[5 q' "$e" "$e"                          # hidden cursor, a beam cursor
printf '%s[?2026hinside a synchronized update' "$e"
printf '%s[?2026l\n' "$e"
printf '%s[?7l%s[23;1H%s' "$e" "$e" "no autowrap: $(printf '%090d' 0)"
printf '%s[?7h%s[24;1H%s' "$e" "$e" "$(printf '%080d' 0)"  # a full last line: wrap pending at the end
printf '%s[?2026h%s[33;44m' "$e" "$e"                    # left on: synchronized output and a pen
