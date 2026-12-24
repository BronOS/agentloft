# Brief: reaching agentloft from elsewhere

Agreed with Oleg on 2026-12-23. Not a design: what and why, never how. The first half of Step 3.6. Changed with Oleg on
2026-12-24: plain settings in place of a choice of ways in, and plain HTTP allowed with a warning; and the desktop app
connects to a daemon on another computer, with or without one of its own.

## Problem

agentloft answers only on `localhost`. An invite link works only on the machine that made it, so Share cannot be used
with another person, and the owner cannot open their own projects from a second computer or a phone. From the try-out of
Step 3.4: "for guest access and share feature, i can configure host/domain name with port forwarding which i want to
use instead of plain/direct IP", and "what is i want to share it with whole network?"

Opening it up is the most dangerous change so far: whoever signs in as the owner can run any command on the machine.

## Who it is for

- The owner, reaching their own machine from another computer or a phone, in a browser.
- The owner whose daemon runs on a server only, with the desktop app as a thin client and no daemon here.
- A guest on another machine, watching the tabs shared with them.

## Goals

- **Plain settings, by their own names:** listen address, port, allowed IPs, public URL, TLS. The people who need this
  know them.
- **Public URL:** `http` or `https`, a host and an optional port, such as `https://example.com`. Every invite and
  pairing link starts with it.
- **What stands in front is not agentloft's business:** a proxy, a tunnel or port forwarding is the owner's own.
- **HTTPS when wanted:** the owner's own certificate files, or a self-signed one whose fingerprint can be compared.
  Without it, a plain warning.
- **The desktop app connects to daemons, local or not:** a list of connections, and a first start that can skip the
  local daemon.
- **Only from the trusted device** can these settings change, behind the system's own
  dialog in the desktop app.
- **Pairing another device** says in plain words what it gives: everything, as the owner. Every connected owner window
  shows a notice when a device is added.
- **Devices** can be disconnected without being removed, and removing one ends its connections at once.
- **Guessing does not pay:** sign-in is slowed after failures, without ever locking the owner out, and connections that
  never sign in are limited.
- **It says what is wrong:** Settings shows what it listens on, whether the certificate is valid and until when, and a
  link that can only work on this machine says so before it is sent.
- Going back to localhost only ends every connection from elsewhere.
- What does not work from another machine yet says so in its place, rather than showing an empty pane.

## Non-goals

The second half of Step 3.6:
- reaching a machine over SSH from the desktop app;
- the Browser's proxy: `localhost` and file pages seen from elsewhere, and a page shared with a guest;
- installers (dmg, deb, AppImage), the keychain, and installing on a server over SSH.

Not in Step 3.6:
- guests who type;
- a relay or an account service of agentloft's own;
- file transfers.

Not in this half, and open for later: getting a certificate automatically (Let's Encrypt). It needs port 80 or 443 open
to the internet, or access to the domain's DNS, so it would not work with a forwarded port such as 8443.

## Constraints

- Foundations §1 and §2, ADRs 0012, 0013, 0020 and 0023, and `docs/v1-invariants.md` §5. No caller is anonymous, and a
  connection that comes through a proxy on this machine is not treated as local.
- The Host and Origin checks stay exact: localhost, the public URL and the address listened on, nothing else.
- Secrets travel only in a link's fragment and a POST body.
- The screens follow `docs/ux/`; the parts of `access.html` that change get a mock-up with the design.
- No test opens a port beyond this machine. The checks across two machines are done by hand.

## Open questions

Answered by Oleg on 2026-12-23:
1. **How his machine will be reached:** any way he sets up: behind something he already runs, or agentloft listening
   itself.
2. **What a paired device from elsewhere may do** (ADR 0021): it is the owner. Pairing says so in plain words, and every
   new device is announced.

For the design:
- Whether pairing goes on using a one-time link, or the code shown on both devices as in the mock-up.
- Whether the access log should resist a paired device.
- What a browser shows for agentloft's own certificate, and what the invite tells the guest about it.

## Done looks like

On his own machines, Oleg:
1. sets the public URL, sends an invite, and it opens on another machine over HTTPS with only the chosen tabs;
2. pairs a phone or a second computer, sees the notice here, and types in a tab from it;
3. disconnects that device, then removes it, and it is out at once;
4. listens on his network with a self-signed certificate and compares its fingerprint;
5. resets to localhost only, and the other machine loses its connection;
6. uses the desktop app on a computer with no daemon, connected to one on a server;
7. tries to change any of this from the paired device's page, and is refused with the reason.
