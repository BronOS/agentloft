---
worth: yes
added: 2026-12-16
---
# Disconnect another device (Settings › Devices and guests)

The mock-up gives every device but the current one a Disconnect button before Remove (`docs/ux/screens/settings.html`,
foundations: "other owner devices may only narrow (revoke, disconnect)"). The protocol has `access.removeDevice` (revokes
the credential) but nothing that only ends a device's live connections and keeps it paired. In 3.1 every device is a
browser on this Mac, so it was moved to Step 3.6 (remote devices), decision D-25 of run 011.

Shape proposed by the client's builder: `access.disconnectDevice { device }`, the same capability as removeDevice, a
distinct close code, an `access.log` line; the page stays signed in but does not reconnect, and shows "Disconnected by
another of your devices" with a Reconnect button.
