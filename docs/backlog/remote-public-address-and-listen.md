# Remote: a public address for links, and listening beyond localhost

For Step 3.6 (Remote), from Oleg's try-out of Step 3.4 (2026-12-21): "for guest access and share feature, i can
configure host/domain name with port forwarding which i want to use instead of plain/direct IP. Also right now it is
binding port on my localhost only, what is i want to share it with whole network?" He chose to keep it in Step 3.6 as
planned.

Two requirements for that run's brief:
1. A public address setting (a host or domain with a port, such as `agentloft.example.com:8443`), used in every guest
   invite and pairing link in place of `localhost` or an IP, so a router's port forward works.
2. Listen on: localhost only (the default), all networks, or a chosen interface. Changing it is `access.widen`: only
   from the trusted device, behind the desktop app's system dialog (ADR 0023), and only with HTTPS (a real
   certificate for a domain; the certificate pinned in the link for a bare IP, ADR 0013), with the sign-in endpoints
   limited and origin-checked.

Found: 2026-12-21, by Oleg during the Step 3.4 try-out.
