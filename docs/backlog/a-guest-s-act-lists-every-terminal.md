---
worth: soon
where: daemon/src/handlers/plugin/host_terminals.rs
added: 2026-12-20
---
# A guest's act lists every terminal of the project to a plugin

`host.terminals.list` and `host.terminals.watch` ignore the call's cause. A guest-aware plugin answering a guest's act
can list every terminal of the project, those in a panel or the overlay stack included, with each one's own title
(the owner's words, not the title a guest sees). A guest's watch is only of the main area.

`host.agents.list` and `host.agents.watch` had the same gap; they now keep a guest's act to the project and to the
main area. The terminals' list needs the same: for a guest's cause, only that guest's project, only `Place::Main`,
and `guest_title` for the title. A guest who sees only some tabs never causes a call, since a guest's act comes from a
view and a guest uses a view only when it sees every tab. If that ever changes (a guest's act from somewhere else),
the cause must carry the guest, or its scope, to narrow by; `CallFrom` carries neither today.
