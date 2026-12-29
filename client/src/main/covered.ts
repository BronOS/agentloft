// On a phone a panel covers all of the centre (ADR 0054). A tab the person puts on show must not come up unseen under it, and
// what they type must never go to a terminal there (ADR 0066). A tab that comes in front by itself leaves the panel.

import { focus } from '../terminal/focus.ts'
import { coversAll, type PanelStore } from './panelStore.ts'

type Store = PanelStore | null | undefined

/**
 * Before a tab of the row comes on show by the person's own act (a pick, a key, a new tab): the panel that covers it goes away.
 * One in a wide window stays. The keys are nobody's then, and the act gives them to the tab. Answers whether a panel went.
 */
export function uncover(store: Store): boolean {
  if (!store || !coversAll(store.state)) return false
  const at = document.activeElement
  if (at instanceof HTMLElement && at.closest('.panel, .vframe')) at.blur()
  focus.off()
  store.putAway()
  return true
}

/** Gives the keys back to the tab on show, after a question or a close; while a panel covers it, to the panel's terminal if that
 * had them, else to nobody. */
export function giveBack(store: Store, terminal: number | null): void {
  const to = store && coversAll(store.state) ? focus.terminal : terminal
  if (to !== null) focus.take(to)
}
