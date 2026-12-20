# The room's auto-pause limit is a setting

A room in cc-cockpit pauses itself after 100 deliveries with no input from the person in any member tab
(`AUTO_PAUSE_DELIVERIES = 100`, `src/main/rooms/room-stop.ts:57`). The number is a constant: there is no setting for
it. In run 014 (Step 3.4), the lead's merge notices to the whole team reached 100 while Oleg was away. Every member
was then left with unread messages until he pressed Resume.

Oleg, 2026-12-20: "when we will port this plugin into agentloft it must be configurable".

When rooms come to agentloft (Step 3.5):
- The limit is a setting the person changes, for example in Settings › Rooms. The default stays 100.
- The setting allows the safety catch to be turned off only with a clear warning, if at all.
- foundations §4 (rooms) and the v1 invariant on pause and resume name the setting.
