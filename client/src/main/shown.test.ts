import type { Layout, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { drawn, hide, itemOfKey, listsOf, moved, places, resized, setOpen, settle, shares, show, staysPut, type Panel } from './shown.ts'

const panel = (keys: string[], on: string[] = [], open = on.length > 0): Panel => ({ keys, on, open })

describe('what a panel shows', () => {
  it('at a side, a thing joins what is there, drawn in the strip’s order', () => {
    const { panel: p, dropped } = show('right', panel(['a', 'b', 'c'], ['c']), 'a')
    expect(dropped).toBeNull()
    expect(p.on).toEqual(['c', 'a'])
    expect(drawn(p)).toEqual(['a', 'c'])
  })

  it('a fourth takes the place of the one shown longest, not of the first on the strip', () => {
    const r = show('left', panel(['a', 'b', 'c', 'd'], ['c', 'a', 'b']), 'd')
    expect(r.dropped).toBe('c')
    expect(drawn(r.panel)).toEqual(['a', 'b', 'd'])
  })

  it('a hidden panel opens on that one alone, whatever it showed before', () => {
    const { panel: p } = show('right', panel(['a', 'b', 'c'], ['a', 'b'], false), 'c')
    expect(drawn(p)).toEqual(['c'])
  })

  it('at the bottom it switches; beside the others it adds, to the same most', () => {
    const p = panel(['a', 'b', 'c', 'd'], ['a'])
    expect(drawn(show('bottom', p, 'b').panel)).toEqual(['b'])
    const two = show('bottom', p, 'b', true).panel
    expect(drawn(two)).toEqual(['a', 'b'])
    const three = show('bottom', two, 'c', true).panel
    expect(show('bottom', three, 'd', true).dropped).toBe('a')
  })

  it('hiding one leaves the others; hiding the last hides the panel, which comes back with it', () => {
    const one = hide(panel(['a', 'b'], ['a', 'b']), 'a')
    expect(drawn(one)).toEqual(['b'])
    const none = hide(one, 'b')
    expect([none.open, drawn(none)]).toEqual([false, []])
    expect(drawn(setOpen(none, true))).toEqual(['b'])
  })

  it('hidden and brought back whole, it shows what it showed; with nothing remembered, its first thing', () => {
    const p = panel(['a', 'b', 'c'], ['c', 'b'])
    expect(setOpen(setOpen(p, false), true).on).toEqual(['c', 'b'])
    expect(drawn(setOpen(panel(['a', 'b']), true))).toEqual(['a'])
    expect(setOpen(panel([]), true)).toEqual({ keys: [], on: [], open: true })
  })
})

describe('when what is in a panel changes', () => {
  it('at a side the others stay, and with none left on show the panel hides', () => {
    const p = settle('right', panel(['a', 'b', 'c'], ['a', 'b']), ['b', 'c'])
    expect(drawn(p)).toEqual(['b'])
    expect(settle('right', p, ['c'])).toEqual({ keys: ['c'], on: [], open: false })
  })

  it('at the bottom the next one is shown, else the one before', () => {
    expect(drawn(settle('bottom', panel(['a', 'b', 'c'], ['b']), ['a', 'c']))).toEqual(['c'])
    expect(drawn(settle('bottom', panel(['a', 'b', 'c'], ['c']), ['a', 'b']))).toEqual(['b'])
    // Two on show, one goes: the other is enough.
    expect(drawn(settle('bottom', panel(['a', 'b', 'c'], ['a', 'b']), ['b', 'c']))).toEqual(['b'])
  })

  it('emptied, a panel hides; opened while empty, it stays and shows what comes', () => {
    expect(settle('bottom', panel(['a'], ['a']), []).open).toBe(false)
    const empty = setOpen(panel([]), true)
    expect(settle('left', empty, [])).toBe(empty)
    expect(drawn(settle('left', empty, ['x']))).toEqual(['x'])
  })

  it('a hidden panel stays hidden, and forgets what is gone', () => {
    expect(settle('bottom', panel(['a', 'b'], ['a', 'b'], false), ['b', 'c'])).toEqual({ keys: ['b', 'c'], on: ['b'], open: false })
  })
})

describe('a move', () => {
  const lists = { left: [], bottom: ['x'], right: ['a', 'b', 'c'] }

  it('goes in front of another, last, or to another panel', () => {
    expect(moved(lists, { key: 'c', to: 'right', before: 'a' }).right).toEqual(['c', 'a', 'b'])
    expect(moved(lists, { key: 'a', to: 'right', before: null }).right).toEqual(['b', 'c', 'a'])
    expect(moved(lists, { key: 'b', to: 'bottom', before: 'x' })).toEqual({ left: [], bottom: ['b', 'x'], right: ['a', 'c'] })
  })

  it('whose anchor went away meanwhile lands last; of a thing no panel holds, nowhere', () => {
    expect(moved(lists, { key: 'a', to: 'bottom', before: 'gone' }).bottom).toEqual(['x', 'a'])
    expect(moved(lists, { key: 'gone', to: 'left', before: null })).toBe(lists)
  })

  it('in front of itself or of the next one changes nothing', () => {
    expect(staysPut(lists, 'b', 'right', 'b')).toBe(true)
    expect(staysPut(lists, 'b', 'right', 'c')).toBe(true)
    expect(staysPut(lists, 'c', 'right', null)).toBe(true)
    expect(staysPut(lists, 'b', 'right', null)).toBe(false)
    expect(staysPut(lists, 'x', 'right', 'b')).toBe(false)
  })
})

describe('the parts of a panel', () => {
  it('one that joins gets the mean of the others’', () => {
    expect(shares(['a', 'b'], {})).toEqual([0.5, 0.5])
    const [a, b, c] = shares(['a', 'b', 'c'], { a: 0.8, b: 0.2 })
    expect(c).toBeCloseTo(1 / 3)
    expect(a! / b!).toBeCloseTo(4)
  })

  it('a line moves the two beside it, and leaves each its least', () => {
    const r = resized([0.25, 0.25, 0.5], 1, 0.4, 0.1)
    expect(r.map((x) => Math.round(x * 100))).toEqual([25, 15, 60])
    expect(resized([0.25, 0.25, 0.5], 1, 0.9, 0.1).map((x) => Math.round(x * 100))).toEqual([25, 65, 10])
    // No room for the least of both: they share it.
    expect(resized([0.5, 0.5], 0, 0.9, 0.8)).toEqual([0.5, 0.5])
  })
})

describe('places on the screen', () => {
  it('a terminal that takes over from another keeps its place; a page never does', () => {
    const one = places(new Map(), ['t1', 'w5'])
    const two = places(one, ['t2', 'w5'])
    expect(two.get('t2')).toBe(one.get('t1'))
    expect(two.get('w5')).toBe(one.get('w5'))
    expect([...one.values()]).not.toContain(places(one, ['t1', 'w6']).get('w6'))
  })

  it('no two share a place, also when the first one comes back beside the second', () => {
    const two = places(places(new Map(), ['t1']), ['t2'])
    const both = places(two, ['t1', 't2'])
    expect(both.get('t2')).toBe(two.get('t2'))
    expect(new Set(both.values()).size).toBe(2)
  })
})

describe('keys', () => {
  it('name what a layout holds: of the terminals, those the window knows', () => {
    const l: Layout = { main: [], left: [{ placement: 7 }], right: [{ page: 8 }, { room: 9 }], bottom: [{ terminal: 1 }, { terminal: 2 }], overlays: [], slots: [] }
    expect(listsOf(l, new Map([[2, {} as TabInfo]]))).toEqual({ left: ['v7'], right: ['w8', 'r9'], bottom: ['t2'] })
    expect(['t1', 'v7', 'w8', 'r9', 'f5'].map(itemOfKey)).toEqual([{ kind: 'terminal', terminal: 1 }, { kind: 'view', placement: 7 }, { kind: 'page', page: 8 }, { kind: 'room', room: 9 }, { kind: 'file', file: 5 }])
  })
})
