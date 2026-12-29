// On a phone a panel covers all of the centre (ADR 0054). A tab the person puts on show must not come up unseen under it, and
// what they type must never go to a terminal there (ADR 0066). A tab that comes in front by itself leaves the panel.

import { focus } from '../terminal/focus.ts'
import { coversAll, overCentre, type PanelStore } from './panelStore.ts'
import { leafOfKey } from './shown.ts'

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

/** The terminal in sight once the overlays are out of it, which gets the keys then: the one of the tab on show, or, while a
 * panel covers that, the one the panel shows. Null: what is in sight is no terminal, so nobody has them. */
export function uncovered(store: Store, terminal: number | null): number | null {
  if (!store || !coversAll(store.state)) return terminal
  const [leaf] = overCentre(store.state).map(leafOfKey)
  return typeof leaf === 'number' ? leaf : null
}
