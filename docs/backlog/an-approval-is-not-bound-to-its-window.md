---
worth: maybe
where: daemon/src/auth/approvals.rs, daemon/src/handlers/access.rs, desktop/src/main/main.ts
added: 2026-12-31
---
# an approval is not bound to the window that got it

Found in the review of Update all (ADR 0081); it is so for every widening since ADR 0023. After the system dialog the page gets the
daemon's approval as a string. The daemon keeps what it is for and until when (30 seconds, once), and not for whom: any connection
signed in by a window ticket can spend it.

What it lets through: a page that keeps the string can spend it after a reload, or hand it to another window of the app, within the
30 seconds. It is still good only for exactly what the person allowed, once, so nothing is widened that they did not say yes to; what
is missing is "from here". `approvals.rs` says that this is no boundary against a script that has taken over the page.

To build: main names the window as it asks for a ticket and for an approval (`access.windowTicket`, `access.approve`), the connection
keeps that name, and `spend` compares it; a new ticket for the same window (a reload) ends what waits for it. A change of the
protocol: an ADR, and the generated files.
