import { afterEach, describe, expect, it } from 'vitest'
import { focus } from '../terminal/focus.ts'
import { giveBack, uncover, uncovered } from './covered.ts'
import { createPanelStore } from './panelStore.ts'

const least = { on: true, width: 720, height: 300 }
/** A window with a terminal in its right panel, which the person has over the centre. */
const window = (width: number) => {
  const p = createPanelStore({ project: 'p1', focused: null, store: null, size: { width, height: 760, head: 74 }, least })
  p.settle({ left: [], bottom: [], right: ['t7'] }, 1)
  p.show('t7')
  focus.take(7)
  return p
}
afterEach(() => focus.off())

describe('a tab of the row, with a panel over the centre', () => {
  it('put on show by the person: on a phone the panel goes, and its keys with it; in a wide window it stays', () => {
    const phone = window(390)
    expect([phone.state.where.right, uncover(phone), phone.state.where.right, focus.terminal]).toEqual(['over', true, 'away', null])
    expect(uncover(phone), 'nothing covers it now').toBe(false)
    const wide = window(900)
    expect([wide.state.where.right, uncover(wide), wide.state.where.right, focus.terminal]).toEqual(['over', false, 'over', 7])
    expect(uncover(null), 'a guest has no panels').toBe(false)
  })

  it('keys given back never go to a terminal that is covered', () => {
    const phone = window(390)
    giveBack(phone, 1)
    expect(focus.terminal).toBe(7)
    // What the panel shows is no terminal's: nobody has them.
    focus.off()
    giveBack(phone, 1)
    expect(focus.terminal).toBeNull()
    phone.putAway()
    giveBack(phone, 1)
    expect(focus.terminal).toBe(1)
    focus.take(7)
    giveBack(window(900), 1)
    expect(focus.terminal).toBe(1)
  })

  it('once the overlays are out of sight, the terminal in sight is the panel’s on a phone, and none if it shows no terminal', () => {
    const phone = window(390)
    expect(uncovered(phone, 1)).toBe(7)
    phone.settle({ left: [], bottom: [], right: ['t7', 'w3'] }, 2)
    phone.show('w3')
    expect(uncovered(phone, 1)).toBeNull()
    phone.putAway()
    expect([uncovered(phone, 1), uncovered(phone, null)]).toEqual([1, null])
    expect([uncovered(window(900), 1), uncovered(null, 1)], 'in a wide window the tab is in sight').toEqual([1, 1])
  })
})
