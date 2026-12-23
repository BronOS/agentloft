# Brief: reaching agentloft from elsewhere

A draft of 2026-12-23, not agreed yet. Not a design: what and why, never how. The first half of Step 3.6.

## Problem

agentloft answers only on `localhost`. An invite link works only on the machine that made it, so Share cannot be used
with another person, and the owner cannot open their own projects from a second computer or a phone. From the try-out of
Step 3.4: "for guest access and share feature, i can configure host/domain name with port forwarding which i want to
use instead of plain/direct IP", and "what is i want to share it with whole network?"

Opening it up is the most dangerous change so far: whoever signs in as the owner can run any command on the machine.

## Who it is for

- The owner, reaching their own machine from another computer or a phone, in a browser.
- A guest on another machine, watching the tabs shared with them.

## Goals

- **Public address:** a setting with a host and a port, such as `agentloft.example.com:8443`. Every invite and pairing
  link uses it.
- **Listen on:** this machine only (the default), all networks, or one chosen interface.
- **Two ways in.** Something the owner already runs, on this machine, receives HTTPS and passes it on (a reverse proxy
  or a tunnel), and agentloft goes on listening on this machine only. Or agentloft listens itself, with HTTPS.
- **Never without HTTPS** on a network. The certificate is the owner's own files, or one agentloft makes, whose
  fingerprint can be compared.
- **Only from the trusted device** can the address, the listening or the certificate change, behind the system's own
  dialog in the desktop app.
- **Pairing another device** says in plain words what it gives: everything, as the owner. Every connected owner window
  shows a notice when a device is added.
- **Devices** can be disconnected without being removed, and removing one ends its connections at once.
- **Guessing does not pay:** sign-in is slowed after failures, without ever locking the owner out, and connections that
  never sign in are limited.
- **It says what is wrong:** Settings shows what it listens on, whether the certificate is valid and until when, and a
  link that can only work on this machine says so before it is sent.
- Going back to "this machine only" ends every connection from elsewhere.
- What does not work from another machine yet says so in its place, rather than showing an empty pane.

## Non-goals

The second half of Step 3.6:
- the desktop app's list of machines, and reaching one over SSH;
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
- The Host and Origin checks stay exact: the canonical address and the public one, nothing else.
- Secrets travel only in a link's fragment and a POST body.
- The screens follow `docs/ux/`; the parts of `access.html` that change get a mock-up with the design.
- No test opens a port beyond this machine. The checks across two machines are done by hand.

## Open questions

For Oleg:
1. **How his machine will be reached:** through something he already runs, by agentloft listening itself, or both. The
   draft says both.
2. **What a paired device from elsewhere may do** (ADR 0021). It can open a terminal, and a terminal can do anything the
   owner can, adding more devices included. The draft accepts that: a paired device is the owner, pairing says so, and
   every new device is announced. The other way is devices that only watch, which makes a phone or a second computer
   much less useful.

For the design:
- Whether pairing goes on using a one-time link, or the code shown on both devices as in the mock-up.
- Whether the access log should resist a paired device.
- What a browser shows for agentloft's own certificate, and what the invite tells the guest about it.

## Done looks like

On his own machines, Oleg:
1. sets the public address, sends an invite, and it opens on another machine over HTTPS with only the chosen tabs;
2. pairs a phone or a second computer, sees the notice here, and types in a tab from it;
3. disconnects that device, then removes it, and it is out at once;
4. listens on his network with agentloft's own certificate and compares its fingerprint;
5. goes back to "this machine only", and the other machine loses its connection;
6. tries to change any of this from the paired device's page, and is refused with the reason.
