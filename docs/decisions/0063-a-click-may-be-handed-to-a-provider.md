# 0063. A plugin may hand the person's click on to a provider

Status: accepted (2026-12-28; Oleg approved the design of Inbox, `docs/design/022-inbox/`). Adds to ADRs 0026 and 0031.

## Context
Inbox shows items of its sources, each a plugin of its own. The person clicks in Inbox's page, and the source has to
act: bring its own view to the front, or sign in at its provider. Both need the person's click, and a click counted only
for the plugin whose page it was made in: a service call carries who called, not the click. A notice that asks again,
after a click that already said it, would come up for every item.

## Decision
A service call may carry the click behind it (`{ hand: true }`).

- Only the owner's own, from the very window, at most 2 s after the press's last message. A guest's act, an agent's, a
  shell's, a timer's and another plugin's never. Without a good click the call is refused (`noClick`) and the provider is
  not called.
- It is used up: one click, one provider, one act there. The caller's backend has nothing left of it: a link or a view it
  asks for after that is asked about first, and so is a link its page opens for the same press. A press that opened a link
  is not handed on: the provider may open a page too, and one press opens one page. Text the plugin put on the clipboard,
  or a view of its own it brought to the front, before the hand-over opens none, and does not stop it. The provider cannot hand it on. Its 2 s are still counted from the press, so a
  provider that starts slowly may get it too late. A call that never reached the provider gives it back.
- It allows two things: the provider's own sign-in page (`oauth.authorize`), and its own view to the front (`views.open`
  with focus, `views.reveal`). No file, Trash, link, clipboard or terminal. They happen at once or not at all: no notice
  asks in their place.
- The provider sees who called: the plugin. The click is a field of its own, `from.handed`, the window it was made in.
  `from.client` stays what it was, a guest's window in a chain.
- A plugin that collects a service may call one provider by name (`to`), since the item clicked is one provider's. For a
  service it only uses, `to` can only be the project's pick.
- A sign-in outlives the call that began it: the provider answers at once, and the daemon keeps its backend running while
  the sign-in waits. From a window on another computer it stays refused, now with a reason (`elsewhere`).
- In the plugin's own page a click is good for one thing too: it brings one view of the plugin's to the front at once, however
  often that one is asked for. Another view asks first (the notice), also from the same handler. The person's next message is a
  new click for this, since the window cannot always tell two quick presses apart.

## Alternatives
- The provider's call counts as the owner's: then every plugin that is called may open files and links for a click in
  another's page.
- Inbox signs in for its sources: then it would hold their tokens.
- A notice in the source's name for each: a second click for what the first one said.

## Consequences
What a plugin may do for the person's click no longer depends only on its own page: a plugin approved to use a service
can pass a click to its provider, for these two things. The window counts the act as used when either happens, so the
next press right after it is a new click. When the provider did nothing with it (a sign-in waits already, the window is on
another computer), the daemon tells the window, and the act counts as used all the same.
