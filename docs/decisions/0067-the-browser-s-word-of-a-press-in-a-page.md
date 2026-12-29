# 0067. The browser's word of a press in a page, where the window sees no pointer over it

Status: accepted (2026-12-29). Changes how ADR 0032 tells the person's press from a page's own move; its rule and the pause stay.
ADR 0063's handed click rests on it.

## Context
ADR 0032 counted focus entering a plugin's frame as the person's press when the pointer was over that frame. Chrome runs a sandboxed
frame in a process of its own, and there the window gets no pointer event at all while the pointer is over it (Chromium 145, 151, 159
and 160). A finger brings none in any browser. So the first plain click in a plugin's page was undone and counted for nothing (Sign in
opened nothing), and the second paused the page. The tests ran in Playwright's headless shell, which keeps such frames in the window's
own process, and did not show it.

What the window does have: the browser's word that the person acted (`navigator.userActivation`). A press or a key in a frame activates
the window that holds it, at the latest when the focus arrives (measured: before the window's next task). A page cannot make it up. But
the word lasts 5 s, and it does not say where the act was. Chrome since 159 also refuses the focus to a page of another origin unless
the person has just acted in that very page; it came with the permissions policy `focus-without-user-activation`, which the page's
features list. Chromium 151 and WebKit let any page take the focus.

## Decision
Focus that enters a plugin's frame, and is no Tab's and not the window's own move, is the person's press when one of these says so:

1. The pointer is over that frame, and nothing was typed here since it came there (as before).
2. In the desktop app, the main process saw the press inside the frame's box (as before; it is asked alone, and the next is not used).
3. Where the window may see no pointer, **the browser's word of an act, taken as the focus arrives.** That is: in a browser that refuses
   pages the focus; for a finger or a pen; and in a Chromium that has not shown the pointer over a plugin's frame yet.

**An act of the person's in the window must not speak for a page.** So the word is used up as soon as the keys are where the person
types (a terminal, a field): after a press there, and after each key, once it has done its work. That takes it from every page as well,
so a page has nothing left of an earlier press in it. Until it is used up, focus that enters a frame is the page's. Everything else is
taken back, and the second pauses the page, as before. The page's own word is never asked.

**A link that may still come of the act is worth more than this.** The browser opens a link that a plugin's backend asks for only while
the act is there. So the window leaves it alone for 5 s after a press of a plugin's action (its button, its row in the palette) until
something came of it, for 2 s after a press in a page that sent its backend a message (as long as ADR 0063's click), and always when the
keys are in no terminal or field once the press is done.

The same holds for a press that crosses with the window's own move of the keys: the pointer need not be seen over the page where it
cannot be.

The project `isolated` in `client/playwright.config.ts` runs the specs of ADRs 0032 and 0063 and of notes on a page in full Chromium.

## Alternatives
- **Trust the page's message that it was pressed:** any page would send it.
- **Trust the word alone, everywhere:** the person's click into a terminal would let a page take the keys for 5 s after it.
- **Keep the frames in the window's process:** the browser decides that, and its isolation is worth having.
- **Set the permissions policy on the frame** (`focus-without-user-activation 'none'`): no difference where it is known, and nothing
  where it is not.

## Consequences
A click, a tap and a key in a plugin's page count in Chrome and in WebKit. What a page can still do:

- **In a browser that lets pages take the focus, for a finger and in a Chromium before 159:** for up to 5 s after any press in the window
  outside a terminal and a field, a page can take the keys and stay. The person's next press or key in a terminal or a field ends that,
  and the page's next move is undone.
- The same for as long as the act is kept for a link: up to 5 s after a press of a plugin's action, 2 s after one in a page, also while
  the person types. Such a page has the keys until the person presses elsewhere.
- **In Chrome since 159** both are open only to a page that the person pressed in less than 5 s before.
- A page that takes the keys from the page the person types in is not looked for but with a panel over the centre, and there a finger's
  or an old Chromium's word is that of the typing (`docs/backlog/page-focus-from-page-to-page.md`).
- A link that takes its plugin longer than 2 s, after the person went on typing in a terminal, may be blocked by the browser.
- With a mouse in Safari and Firefox the rule is as it was (`docs/backlog/page-focus-hover-gap.md`). Firefox was not tried.
- Keys typed in the moment between a grab and its undoing go to the page, twice in one load, as in ADR 0032.
- The desktop app (Chromium 156, which runs these frames in their own processes too) reads the mouse in its main process, so by
  its code it had not this fault. It does not read a finger: a tap on a touch screen there is still taken for a grab.
