import { describe, expect, it } from 'vitest'
import { createPanelStore, inSight } from './panelStore.ts'
import { drawn, type Lists } from './shown.ts'
import { loadPanels, savePanels, type KeyStore } from './sizes.ts'

function memory(): KeyStore {
  const m = new Map<string, string>()
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) }
}
const lists = (l: Partial<Lists>): Lists => ({ left: [], bottom: [], right: [], ...l })
const started = (l: Partial<Lists>, store: KeyStore = memory(), focused: string | null = null) => {
  const p = createPanelStore({ project: 'p1', focused, store })
  p.settle(lists(l), 1)
  return p
}
const shows = (p: ReturnType<typeof started>, side: 'left' | 'bottom' | 'right') => drawn(p.state.sides[side])
const idle = { open: true, typing: () => false }

describe('a window’s panels at its start', () => {
  it('nothing stored: a panel that holds something shows its first thing, or the one with the keys', () => {
    expect(shows(started({ right: ['a', 'b'] }), 'right')).toEqual(['a'])
    expect(shows(started({ right: ['a', 'b'] }, memory(), 'b'), 'right')).toEqual(['b'])
  })

  it('opened on one that was not shown last time: it shows, beside the others at a side', () => {
    const store = memory()
    const p = started({ right: ['a', 'b'], bottom: ['x', 'y'] }, store)
    expect([shows(p, 'right'), shows(p, 'bottom')]).toEqual([['a'], ['x']])
    p.show('x')
    expect(shows(started({ right: ['a', 'b'], bottom: ['x', 'y'] }, store, 'y'), 'bottom')).toEqual(['y'])
    expect(shows(started({ right: ['a', 'b'], bottom: ['x', 'y'] }, store, 'b'), 'right')).toEqual(['a', 'b'])
  })

  it('come back as they were: what each showed, hidden or not', () => {
    const store = memory()
    const p = started({ right: ['a', 'b', 'c'], bottom: ['x', 'y'] }, store)
    p.show('c')
    p.show('y')
    p.panel('bottom', false)
    const again = started({ right: ['a', 'b', 'c'], bottom: ['x', 'y'] }, store)
    expect(shows(again, 'right')).toEqual(['a', 'c'])
    expect(again.state.sides.bottom.open).toBe(false)
    again.panel('bottom')
    expect(shows(again, 'bottom')).toEqual(['y'])
  })

  it('what an earlier version stored: a hidden panel stays hidden', () => {
    const store = memory()
    savePanels('p1', { hidden: ['right'], pinned: [], on: {}, shares: {} }, store)
    const p = started({ right: ['a'], bottom: ['x'] }, store)
    expect([p.state.sides.right.open, p.state.sides.bottom.open]).toEqual([false, true])
  })

  it('a layout with nothing in the panels decides nothing: what is stored waits for what comes', () => {
    const store = memory()
    savePanels('p1', { hidden: [], pinned: [], on: { right: ['b'] }, shares: {} }, store)
    const p = started({}, store)
    p.settle(lists({ right: ['a', 'b'] }), 2)
    expect(shows(p, 'right')).toEqual(['b'])
  })

  // The person switches a plugin on in Settings, which is another screen: its panel is there when they come back (ADR 0072).
  it('a plugin’s view that came while the window was away opens nothing, and is marked until it is shown', () => {
    const store = memory()
    started({ left: ['v1'] }, store)
    const p = started({ left: ['v1', 'v2'], right: ['v3'] }, store)
    expect([shows(p, 'left'), shows(p, 'right')]).toEqual([['v1'], []])
    expect([...p.state.news].toSorted()).toEqual(['v2', 'v3'])
    p.show('v2')
    expect([...p.state.news]).toEqual(['v3'])
    // Still not seen at the next start, it is still new; the one that was shown is not.
    const again = started({ left: ['v1', 'v2'], right: ['v3'] }, store)
    expect(shows(again, 'left')).toEqual(['v1', 'v2'])
    expect([...again.state.news]).toEqual(['v3'])
    expect(shows(again, 'right')).toEqual([])
    again.panel('right')
    expect(shows(again, 'right')).toEqual(['v3'])
    expect([...started({ left: ['v1', 'v2'], right: ['v3'] }, store).state.news]).toEqual([])
  })

  it('the same in a project that had nothing in its panels; one this browser never showed opens with what it holds', () => {
    const store = memory()
    started({}, store)
    const p = started({ right: ['v3'] }, store)
    expect([shows(p, 'right'), [...p.state.news]]).toEqual([[], ['v3']])
    const first = started({ right: ['v3'] })
    expect([shows(first, 'right'), [...first.state.news]]).toEqual([['v3'], []])
    // Not laid out yet: a new project's own panels come a moment after it, and are no news.
    const fresh = createPanelStore({ project: 'p1', focused: null, store: memory() })
    fresh.settle(lists({}), 0)
    fresh.settle(lists({ left: ['v1'] }), 1)
    expect([shows(fresh, 'left'), [...fresh.state.news]]).toEqual([['v1'], []])
    // Rev 0 as well right after the daemon's start, in a project with tabs: that one was in use.
    const used = memory()
    createPanelStore({ project: 'p1', focused: null, store: used }).settle(lists({}), 0, true)
    const later = started({ right: ['v3'] }, used)
    expect([shows(later, 'right'), [...later.state.news]]).toEqual([[], ['v3']])
  })

  it('a terminal or a page that came meanwhile shows, and so does what is asked for', () => {
    const store = memory()
    started({}, store)
    const p = createPanelStore({ project: 'p1', focused: null, store })
    p.show('v3')
    p.settle(lists({ right: ['v3'], bottom: ['t1'] }), 1)
    expect([shows(p, 'right'), shows(p, 'bottom'), [...p.state.news]]).toEqual([['v3'], ['t1'], []])
  })
})

describe('showing', () => {
  it('waits for the layout that holds the thing', () => {
    const p = started({ right: ['a'] })
    p.show('b')
    expect(shows(p, 'right')).toEqual(['a'])
    p.settle(lists({ right: ['a', 'b'] }), 2)
    expect(shows(p, 'right')).toEqual(['a', 'b'])
  })

  it('what is on show already stays with what is beside it', () => {
    const p = started({ bottom: ['x', 'y'] })
    p.show('y', true)
    p.show('x')
    expect(shows(p, 'bottom')).toEqual(['x', 'y'])
  })

  it('tells what a fourth took the place of', () => {
    const p = started({ right: ['a', 'b', 'c', 'd'] })
    const gone: string[] = []
    p.onMadeRoom((k) => gone.push(k))
    for (const k of ['b', 'c', 'd']) p.show(k)
    expect(gone).toEqual(['a'])
  })
})

describe('something that came by itself', () => {
  it('shows where nobody types, beside what is there', () => {
    const p = started({ right: ['a', 'w1'] })
    p.quiet('w1', idle)
    expect(shows(p, 'right')).toEqual(['a', 'w1'])
    expect(p.state.news.size).toBe(0)
  })

  it('leaves what the person types in as it is, and is marked until shown', () => {
    const p = started({ bottom: ['x', 'w1'] })
    p.quiet('w1', { open: true, typing: (side, on) => side === 'bottom' && on.includes('x') })
    expect(shows(p, 'bottom')).toEqual(['x'])
    expect([...p.state.news]).toEqual(['w1'])
    p.show('w1')
    expect(p.state.news.size).toBe(0)
  })

  it('a hidden panel opens only for one that is new there', () => {
    const p = started({ right: ['a', 'w1'] })
    p.panel('right', false)
    p.quiet('w1', { ...idle, open: false })
    expect([shows(p, 'right'), [...p.state.news]]).toEqual([[], ['w1']])
    p.quiet('w1', idle)
    expect(shows(p, 'right')).toEqual(['w1'])
  })

  it('a plugin’s view that is not on show is marked', () => {
    const p = started({ right: ['a'] })
    p.settle(lists({ right: ['a', 'v3'] }), 2)
    expect([...p.state.news]).toEqual(['v3'])
  })
})

describe('a move', () => {
  it('shows at once and stays while layouts from before it arrive', () => {
    const p = started({ right: ['a', 'b', 'c'] })
    const settle = p.move('c', 'right', 'a')
    expect(p.state.sides.right.keys).toEqual(['c', 'a', 'b'])
    p.settle(lists({ right: ['a', 'b', 'c', 'd'] }), 2)
    expect(p.state.sides.right.keys).toEqual(['c', 'a', 'b', 'd'])
    settle(3)
    p.settle(lists({ right: ['a', 'b', 'c', 'd'] }), 2)
    expect(p.state.sides.right.keys).toEqual(['c', 'a', 'b', 'd'])
    // The layout that holds it: from here on, only what the daemon says.
    p.settle(lists({ right: ['c', 'a', 'b', 'd'] }), 3)
    p.settle(lists({ right: ['a', 'c', 'b', 'd'] }), 4)
    expect(p.state.sides.right.keys).toEqual(['a', 'c', 'b', 'd'])
  })

  it('what was on show is on show in its new panel, alone at the bottom; what was not stays hidden', () => {
    const p = started({ right: ['a', 'b', 'c'], bottom: ['x'] })
    p.move('a', 'bottom', null)(2)
    expect(shows(p, 'bottom')).toEqual(['a'])
    expect(p.state.sides.right.open).toBe(false)
    p.move('b', 'left', null)(3)
    expect([p.state.sides.left.keys, p.state.sides.left.open]).toEqual([['b'], false])
  })

  it('refused, it goes back and is shown where it was', () => {
    const p = started({ right: ['a'], bottom: ['x'] })
    p.move('a', 'bottom', null)(null)
    expect([p.state.sides.right.keys, shows(p, 'right')]).toEqual([['a'], ['a']])
    expect(shows(p, 'bottom')).toEqual(['x'])
  })

  it('to another panel forgets the size it had beside others', () => {
    const store = memory()
    const p = started({ right: ['a', 'b'] }, store)
    p.share({ a: 0.8, b: 0.2 })
    p.move('a', 'right', null)(2)
    expect(p.state.shares).toEqual({ a: 0.8, b: 0.2 })
    p.move('a', 'left', null)(3)
    expect(loadPanels('p1', store).shares).toEqual({ b: 0.2 })
  })
})

describe('with little room', () => {
  const least = { on: true, width: 720, height: 300 }
  const wide = { width: 1800, height: 1000, head: 76 }
  /** Room for the left one, not for the right one too. */
  const tight = { ...wide, width: 1200 }
  const phone = { ...wide, width: 390 }
  const all = { left: ['l'], bottom: ['x', 'y'], right: ['a', 'b'] }
  const sized = (l: Partial<Lists>, size: typeof wide, store: KeyStore = memory()) => {
    const p = createPanelStore({ project: 'p1', focused: null, store, size, least })
    p.settle(lists(l), 1)
    return p
  }
  const where = (p: ReturnType<typeof sized>) => {
    const { left, bottom, right } = p.state.where
    return [left, bottom, right]
  }

  it('an away panel is as open as before, is not kept as hidden, and comes back as it was', () => {
    const store = memory()
    const p = sized(all, wide, store)
    p.show('b')
    p.room(tight, least)
    expect(where(p)).toEqual(['beside', 'beside', 'away'])
    expect(inSight(p.state, 'right')).toEqual([])
    p.share({ l: 1 })
    expect(loadPanels('p1', store)).toMatchObject({ hidden: [], on: { right: ['a', 'b'] } })
    p.room(wide, least)
    expect(inSight(p.state, 'right')).toEqual(['a', 'b'])
  })

  it('tells nobody of a size that changes nothing', () => {
    const p = sized(all, wide)
    // Until the person sets the left one's width, every size gives it another part of the window.
    p.resize('left', 0.25)
    let told = 0
    p.subscribe(() => told++)
    for (let width = 1800; width > 1700; width--) p.room({ ...wide, width }, least)
    expect(told).toBe(0)
    p.room(tight, least)
    expect(told).toBe(1)
  })

  it('a person’s act brings an away panel over the centre: its icon, its key, a thing opened or moved into it', () => {
    const p = sized(all, tight)
    p.show('b')
    expect([where(p)[2], inSight(p.state, 'right')]).toEqual(['over', ['a', 'b']])
    p.putAway()
    expect(where(p)[2]).toBe('away')
    p.panel('right')
    expect(where(p)[2]).toBe('over')
    p.panel('right')
    expect([where(p)[2], p.state.sides.right.open]).toEqual(['away', true])
    p.show('c')
    p.settle(lists({ ...all, right: ['a', 'b', 'c'] }), 2)
    expect(inSight(p.state, 'right')).toEqual(['a', 'b', 'c'])
    p.putAway()
    p.move('l', 'right', null)(3)
    expect(where(p)).toEqual([null, 'beside', 'beside'])
  })

  it('one at a time is over the centre, and it is put away for good once there is room', () => {
    const p = sized(all, { ...wide, width: 900, height: 500 })
    expect(where(p)).toEqual(['away', 'away', 'away'])
    p.panel('left')
    p.panel('bottom')
    expect(where(p)).toEqual(['away', 'over', 'away'])
    p.room(wide, least)
    p.room({ ...wide, width: 900, height: 500 }, least)
    expect(where(p)).toEqual(['away', 'away', 'away'])
  })

  it('hiding the last thing over the centre puts it away, with it; one of two is hidden', () => {
    const p = sized(all, tight)
    p.show('b')
    p.hide('a')
    p.hide('b')
    expect([where(p)[2], p.state.sides.right.on]).toEqual(['away', ['b']])
  })

  it('an empty panel over the centre is hidden once it is put away', () => {
    for (const away of ['panel', 'putAway'] as const) {
      const p = sized({ left: ['l'] }, tight)
      p.panel('right')
      expect(where(p)).toEqual(['beside', null, 'over'])
      p[away]('right')
      expect(where(p)).toEqual(['beside', null, null])
    }
  })

  it('pinned, a panel stays beside the centre, here and at the next start; let go, it is over it', () => {
    const store = memory()
    const p = sized(all, tight, store)
    p.panel('right')
    p.pin('right', true)
    expect(where(p)).toEqual(['away', 'beside', 'beside'])
    expect(where(sized(all, tight, store))).toEqual(['away', 'beside', 'beside'])
    p.pin('right', false)
    expect(where(p)).toEqual(['beside', 'beside', 'over'])
    expect(loadPanels('p1', store).pinned).toEqual([])
  })

  it('what comes by itself never opens over the centre nor takes another panel’s place: it is marked until seen', () => {
    const p = sized({ ...all, right: ['a', 'w1'] }, tight)
    p.quiet('w1', idle)
    expect([where(p)[2], [...p.state.news]]).toEqual(['away', ['w1']])
    p.panel('right')
    expect([inSight(p.state, 'right'), [...p.state.news]]).toEqual([['a'], ['w1']])
    p.show('w1')
    expect(p.state.news.size).toBe(0)
    // The right one is beside the centre, and an opened left one would take its place.
    const q = sized({ left: ['w2'], right: ['a'] }, tight)
    q.panel('left', false)
    expect(where(q)).toEqual([null, null, 'beside'])
    q.quiet('w2', idle)
    expect([where(q), [...q.state.news]]).toEqual([[null, null, 'beside'], ['w2']])
    q.reveal('left')
    q.panel('right')
    expect(where(q)).toEqual(['beside', null, 'over'])
  })

  it('a plugin’s view that comes into an away panel is marked', () => {
    const p = sized({ left: ['l'] }, tight)
    p.panel('right')
    p.room({ ...tight, width: 1201 }, least)
    p.settle(lists({ left: ['l'], right: ['v3'] }), 2)
    // The empty panel the person has open shows it.
    expect([inSight(p.state, 'right'), p.state.news.size]).toEqual([['v3'], 0])
    p.putAway()
    p.settle(lists({ left: ['l'], right: ['v3', 'v4'] }), 3)
    expect([...p.state.news]).toEqual(['v4'])
  })

  it('a phone shows one thing over the centre, and what a wide window shows stays as it was', () => {
    const store = memory()
    const p = sized(all, wide, store)
    p.show('b')
    p.panel('left', false)
    const before = JSON.stringify([p.state.sides, loadPanels('p1', store)])
    p.room(phone, least)
    expect(where(p)).toEqual([null, 'away', 'away'])
    const seen = () => (['left', 'bottom', 'right'] as const).map((s) => inSight(p.state, s))
    p.show('y')
    expect(seen()).toEqual([[], ['y'], []])
    p.show('l')
    expect(seen()).toEqual([['l'], [], []])
    p.hide('l')
    expect(seen()).toEqual([[], [], []])
    p.panel('right')
    expect(seen()).toEqual([[], [], ['b']])
    p.show('a')
    p.panel('right')
    p.panel('right')
    expect(seen()).toEqual([[], [], ['a']])
    p.only('b')
    p.quiet('y', idle)
    expect([seen(), [...p.state.news]]).toEqual([[[], [], ['b']], ['y']])
    p.room(wide, least)
    expect(JSON.stringify([p.state.sides, loadPanels('p1', store)])).toBe(before)
    expect(where(p)).toEqual([null, 'beside', 'beside'])
  })

  it('on a phone, a thing moved to another panel stays in sight; one that ends uncovers the centre', () => {
    const p = sized(all, phone)
    p.show('b')
    p.move('b', 'left', null)(2)
    expect([where(p)[0], inSight(p.state, 'left')]).toEqual(['over', ['b']])
    p.settle(lists({ left: ['l'], bottom: ['x', 'y'], right: ['a'] }), 3)
    expect(where(p)).toEqual(['away', 'away', 'away'])
  })

  it('a line stops where the centre is at its minimum', () => {
    const p = sized(all, wide)
    p.resize('left', 0.28)
    p.resize('right', 0)
    expect(where(p)).toEqual(['beside', 'beside', 'beside'])
    expect((p.state.at.right - p.state.at.left) * 1800 - 16).toBeCloseTo(720)
    p.pin('right', true)
    p.resize('right', 0)
    expect(p.state.at.right).toBe(0.4)
    expect(where(p)).toEqual(['away', 'beside', 'beside'])
  })
})

const size = (width: number) => ({ width, height: 900, head: 76 })

describe('the left panel’s width', () => {
  const least = { on: true, width: 720, height: 300 }
  const made = (store: KeyStore, width = 1520) => {
    const p = createPanelStore({ project: 'p1', focused: null, store, size: size(width), least })
    p.settle(lists({ left: ['v1'] }), 1)
    return p
  }
  it('is the same in every window until the person sets it, and again once they put it back', () => {
    const store = memory()
    const p = made(store)
    expect(p.state.at.left * 1520).toBeCloseTo(304, 6)
    p.room(size(1900), least)
    expect(p.state.at.left * 1900).toBeCloseTo(304, 6)

    p.resize('left', 0.3)
    p.room(size(1520), least)
    expect(p.state.at.left).toBe(0.3)
    expect(made(store).state.at.left).toBe(0.3)

    p.resize('left', p.start('left'))
    p.room(size(1900), least)
    expect(p.state.at.left * 1900).toBeCloseTo(304, 6)
    expect(made(store).state.at.left * 1520).toBeCloseTo(304, 6)
  })
})
