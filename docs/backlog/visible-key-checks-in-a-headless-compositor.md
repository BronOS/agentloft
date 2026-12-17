---
worth: soon
where: desktop/scripts/machine.mjs, desktop/scripts/type-linux.sh (the visible typing and latency checks)
added: 2026-12-17
---
# the visible key checks, in a compositor that needs no person

Step 3.2's real-key checks on Linux (`machine.mjs typing`: Ctrl keys, dead keys and Russian arrive once and unchanged;
`machine.mjs latency`: key to paint with 11 terminals open; both under Wayland and `AGENTLOFT_X11=1`) are not
measured. On the person's desktop (Hyprland, layout `us` alone), `wtype` keys arrived remapped: wtype sends key codes
from a keymap of its own, and the app read them with the US keymap ("abc" arrived as ESC 1 2). It was the same under
XWayland, and the same with fcitx5 stopped. Whether the compositor does not pass wtype's keymap on or the app ignores it
was not tested. Each try also took the person's screen and hands.

Run them in a nested or headless compositor instead (a headless sway or Hyprland session, or a nested one in a window
of its own), started by the script, with the app and wtype inside it:
- first a control: wtype into a plain terminal in that session, to tell a compositor keymap problem from the app's;
- if wtype's keymap still does not arrive, inject below the keymap (a virtual keyboard with the session's own keymap,
  or uinput keys with layouts that have the dead keys and Russian);
- then the typing rows and the latency run as `machine.mjs` has them, and screenshots under Wayland and XWayland.

Done when docs/spikes/step-3.2.md has these rows measured, or says why a compositor without a person cannot measure
them.
