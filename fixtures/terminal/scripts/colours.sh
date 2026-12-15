#!/bin/sh
# 16 colours with each attribute, the 256-colour table, a truecolour ramp, then underline styles and colours.
for a in 0 1 2 3 4 7 8 9; do
  for c in 30 31 32 33 34 35 36 37 90 91 92 93 94 95 96 97; do printf '\033[%d;%dm%s\033[0m' "$a" "$c" "Ab"; done
  for c in 40 41 42 43 44 45 46 47 100 101 102 103 104 105 106 107; do printf '\033[%d;%dm  \033[0m' "$a" "$c"; done
  printf '\n'
done
i=0
while [ $i -lt 256 ]; do
  printf '\033[38;5;%dm%03d\033[48;5;%dm \033[0m' $i $i $((255 - i))
  i=$((i + 1))
  [ $((i % 16)) -eq 0 ] && printf '\n'
done
i=0
while [ $i -lt 64 ]; do
  printf '\033[48;2;%d;%d;%dm\033[38;2;%d;%d;%dmx' $((i * 4)) $((255 - i * 4)) 128 255 $((i * 4)) 0
  i=$((i + 1))
done
printf '\033[0m\n'
printf '\033[4:1msingle\033[0m \033[4:2mdouble\033[0m \033[4:3mcurly\033[0m \033[4:4mdotted\033[0m \033[4:5mdashed\033[0m\n'
printf '\033[4;58;5;196mred underline\033[0m \033[4;58;2;0;128;255mrgb underline\033[0m\n'
printf '\033[41mbackground erased to the end\033[K\033[0m\n'
printf '\033[1;31mbold red then the pen stays: \033[44m'
