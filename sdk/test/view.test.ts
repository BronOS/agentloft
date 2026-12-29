// The pure reading of a layout (which tab holds a terminal, a tab's key, its panes, the pane beside another one), and
// a window's own view of it: the selected tab, the member each group or split shows, and the pane
// chosen. Layouts are built by hand, the way the daemon's pure layout operations leave them.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  keyOf,
  members,
  neighbour,
  panes,
  terminalsOnly,
  topOf,
  type TerminalItem as Item,
  type TerminalLayout as Layout,
  type TerminalTop as Top,
} from '@agentloft/sdk/layout.ts'
import { createView, type ClientView } from '../src/view.ts'

const p = (terminal: number) => ({ kind: 'pane', terminal }) as const
const row = (id: string, ...children: Item[]) => ({ kind: 'split', id, axis: 'row', children }) as const
const col = (id: string, ...children: Item[]) => ({ kind: 'split', id, axis: 'column', children }) as const
const group = (id: string, ...members: Item[]): Top => ({ kind: 'group', id, members })
const lay = (main: Top[], o: Partial<Layout> = {}): Layout => ({
  main,
  left: [],
  right: [],
  bottom: [],
  overlays: [],
  ...o,
})

/** A layout source like the window's: `set` replaces the layout and tells every listener. */
function source(first: Layout) {
  let layout = first
  const listeners = new Set<() => void>()
  const moved: number[] = []
  return {
    moved,
    set(l: Layout) {
      layout = l
      for (const cb of listeners) cb()
    },
    view(start: number | null, restore?: { shown: Record<string, string>; focused: number | null }): ClientView {
      return createView({
        layout: () => layout,
        onLayout: (cb) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        start,
        ...(restore ? { restore } : {}),
        moved: (t) => moved.push(t),
      })
    },
  }
}

const state = (v: ClientView) => ({ selected: v.selected, shown: { ...v.shown }, focused: v.focused })

describe('view', () => {
  it('the view follows the layout', () => {
    const tabs = [p(1), group('g', p(2), row('s', p(3), p(4))), p(5), p(6)]
    const src = source(lay(tabs, { bottom: [{ terminal: 9 }] }))
    const v = src.view(4)

    // `show` picks the tab, the group's member and the pane.
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 's', s: 't4' }, focused: 4 })
    v.show(2)
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 't2', s: 't4' }, focused: 2 })
    v.show(5)
    assert.deepEqual(state(v), { selected: 't5', shown: { g: 't2', s: 't4' }, focused: 5 })
    v.show(9)
    assert.deepEqual(state(v), { selected: 't5', shown: { g: 't2', s: 't4' }, focused: 9 }, 'a panel pane: no tab')
    v.show(5)

    // Another window adds a tab and reorders: the selection stays.
    src.set(lay([p(1), p(5), group('g', p(2), row('s', p(3), p(4))), p(6), p(7)]))
    assert.deepEqual(state(v), { selected: 't5', shown: { g: 't2', s: 't4' }, focused: 5 })

    // The selected tab is split: the selection is the split now, and the pane stays chosen.
    src.set(lay([p(1), row('n', p(5), p(8)), group('g', p(2), row('s', p(3), p(4))), p(6), p(7)]))
    assert.deepEqual(state(v), { selected: 'n', shown: { g: 't2', s: 't4', n: 't5' }, focused: 5 })

    // The selected tab closes: the next tab.
    src.set(lay([p(1), group('g', p(2), row('s', p(3), p(4))), p(6), p(7)]))
    assert.equal(v.selected, 'g')
    assert.equal(v.focused, 2, 'the pane its group shows')

    // It and the one after it close at once: no tab after it is left, so the previous one.
    v.show(6)
    src.set(lay([p(1), group('g', p(2), row('s', p(3), p(4)))]))
    assert.deepEqual([v.selected, v.focused], ['g', 2])
    v.show(1)
    src.set(lay([group('g', p(2), row('s', p(3), p(4))), p(10)]))
    assert.deepEqual([v.selected, v.focused], ['g', 2])

    // The last tab closes: nothing is selected; a new tab is.
    src.set(lay([], { bottom: [{ terminal: 9 }] }))
    assert.deepEqual([v.selected, v.focused], [null, null])
    src.set(lay([p(11)], { bottom: [{ terminal: 9 }] }))
    assert.deepEqual([v.selected, v.focused], ['t11', 11])
  })

  it('a member closed gives way to the next one, else the previous', () => {
    const src = source(lay([group('g', p(1), p(2), p(3))]))
    const v = src.view(2)
    src.set(lay([group('g', p(1), p(3))]))
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 't3' }, focused: 3 })
    src.set(lay([group('g', p(1), p(4))]))
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 't1' }, focused: 1 }, 'the last one: the previous')
  })

  it('another window moving the chosen pane keeps it chosen', () => {
    const src = source(lay([p(1), group('g', p(2), p(3)), row('s', p(4), p(5))]))
    const v = src.view(1)
    // 1 joins the group: the tab it was is gone, so the view follows 1 into the group and shows it there.
    src.set(lay([group('g', p(2), p(3), p(1)), row('s', p(4), p(5))]))
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 't1' }, focused: 1 })
    // Another member is moved out: nothing here changes.
    src.set(lay([group('g', p(2), p(1)), row('s', p(4), p(5)), p(3)]))
    assert.deepEqual(state(v), { selected: 'g', shown: { g: 't1' }, focused: 1 })
  })

  it('a pane moved out of the selected split leaves the split selected', () => {
    const src = source(lay([row('s', p(1), p(2), p(3)), p(4)]))
    const v = src.view(2)
    src.set(lay([row('s', p(1), p(3)), p(4)], { bottom: [{ terminal: 2 }] }))
    // The split shows its next pane; the chosen pane stays chosen in the panel, where the keys still go.
    assert.deepEqual(state(v), { selected: 's', shown: { s: 't3' }, focused: 2 })
  })

  it('a start and a restore set the first view', () => {
    const l = lay([p(1), group('g', p(2), row('s', p(3), p(4)))])
    const restore = { shown: { g: 's', s: 't3', gone: 't9' }, focused: 3 }
    assert.deepEqual(state(source(l).view(null, restore)), { selected: 'g', shown: { g: 's', s: 't3' }, focused: 3 })
    assert.deepEqual(state(source(l).view(2, restore)), { selected: 'g', shown: { g: 't2', s: 't3' }, focused: 2 })
    assert.deepEqual(state(source(l).view(1, restore)), { selected: 't1', shown: { g: 's', s: 't3' }, focused: 1 })
    assert.deepEqual(
      state(source(l).view(null, { shown: { g: 's' }, focused: null })),
      { selected: 't1', shown: { g: 's' }, focused: 1 },
      'nothing named: the first tab',
    )
    assert.deepEqual(
      state(source(l).view(null, { shown: { g: 't7', s: 'nope' }, focused: 99 })),
      { selected: 't1', shown: {}, focused: 1 },
      'what no longer exists is dropped',
    )
    assert.deepEqual(state(source(lay([])).view(5)), { selected: null, shown: {}, focused: null })
  })

  it('tells each change once, and only a change', () => {
    const src = source(lay([p(1), p(2)]))
    const v = src.view(1)
    let n = 0
    const off = v.onChange(() => n++)
    v.show(1)
    assert.equal(n, 0, 'showing what is shown changes nothing')
    v.show(2)
    assert.equal(n, 1)
    src.set(lay([p(1), p(2), p(3)]))
    assert.equal(n, 1, 'a new tab elsewhere changes nothing here')
    src.set(lay([p(1), p(3)]))
    assert.equal(n, 2)
    off()
    v.show(1)
    assert.equal(n, 2)
  })

  it('show reads the newest layout, even before it is told', () => {
    let layout = lay([p(1)])
    const v = createView({ layout: () => layout, onLayout: () => () => {}, start: 1, moved: () => {} })
    layout = lay([p(1), row('s', p(2), p(3))])
    v.show(3)
    assert.deepEqual(state(v), { selected: 's', shown: { s: 't3' }, focused: 3 })
  })

  it('a terminal that changes host is told, once', () => {
    const src = source(lay([p(1), row('s', p(2), p(3)), p(4)], { bottom: [{ terminal: 5 }] }))
    src.view(1)
    // 1 is split with 6 (a new terminal), 3 goes to the bottom panel, 5 comes up as a tab, 4 only moves along the row.
    src.set(lay([row('n', p(1), p(6)), p(2), p(5), p(4)], { bottom: [{ terminal: 3 }] }))
    assert.deepEqual(src.moved.sort(), [1, 2, 3, 5])
  })
})

describe('layout', () => {
  const l = lay([p(1), group('g', p(2), row('s', p(3), p(4))), p(5)], {
    bottom: [{ terminal: 6 }],
    overlays: [{ terminal: 7, opener: { kind: 'shell' } }],
  })

  it('a tab is keyed by its node, a lone pane by its terminal', () => {
    assert.deepEqual(l.main.map(keyOf), ['t1', 'g', 't5'])
    assert.equal(keyOf(row('s', p(3), p(4))), 's')
  })

  it('finds the tab that holds a terminal, and only in the tab row', () => {
    assert.equal(topOf(l, 4), l.main[1])
    assert.equal(topOf(l, 5), l.main[2])
    assert.equal(topOf(l, 6), null)
    assert.equal(topOf(l, 7), null)
    assert.equal(topOf(l, 99), null)
  })

  it('lists panes in order, and the whole tab row', () => {
    assert.deepEqual(panes(l.main[1]!), [2, 3, 4])
    assert.deepEqual(panes({ terminal: 6 }), [6])
    assert.deepEqual(panes({ terminal: 7, opener: { kind: 'shell' } }), [7])
    assert.deepEqual(members(l), [1, 2, 3, 4, 5])
  })

  it('finds the pane beside another one', () => {
    // 1 | 2
    //   |---
    //   | 3 | 4
    const s = row('a', p(1), col('b', p(2), row('c', p(3), p(4))))
    assert.equal(neighbour(s, 1, 'right'), 2, '2 and 3 share as much of the edge: the first wins')
    assert.equal(neighbour(s, 1, 'left'), null)
    assert.equal(neighbour(s, 2, 'left'), 1)
    assert.equal(neighbour(s, 2, 'down'), 3)
    assert.equal(neighbour(s, 4, 'up'), 2)
    assert.equal(neighbour(s, 4, 'left'), 3)
    assert.equal(neighbour(s, 3, 'left'), 1)
    assert.equal(neighbour(s, 3, 'down'), null)
    assert.equal(neighbour(p(1), 1, 'right'), null, 'a lone pane has no neighbour')
    assert.equal(neighbour(s, 9, 'right'), null, 'a pane that is not there has none')
  })

  it('in thirds, picks the pane that shares the most of the edge', () => {
    // 1 | 3
    // 2 |
    // with 1 and 2 split at 1/2 and 3 a column of thirds on the right: 1 shares most with 3's top third
    const s = row('a', col('b', p(1), p(2)), col('c', p(3), p(4), p(5)))
    assert.equal(neighbour(s, 1, 'right'), 3)
    assert.equal(neighbour(s, 2, 'right'), 5)
    assert.equal(neighbour(s, 4, 'left'), 1, 'a tie goes to the first')
  })
})

describe('terminalsOnly', () => {
  const p = (terminal: number) => ({ kind: 'pane' as const, terminal })
  const v = (placement: number) => ({ kind: 'view' as const, placement })

  it('skips every view, normalizes what is left as the daemon does, and keeps the rest', () => {
    const column = { kind: 'split' as const, id: 'c', axis: 'column' as const, children: [p(3), v(3)] }
    const wire = {
      main: [
        v(1),
        { kind: 'group' as const, id: 'g', name: 'Work', members: [p(1), v(2)] },
        { kind: 'split' as const, id: 's', axis: 'row' as const, children: [p(2), column] },
        { kind: 'group' as const, id: 'h', members: [p(4), p(5)] },
      ],
      left: [{ placement: 4 }, { terminal: 6, entry: 'files' }],
      right: [],
      bottom: [{ terminal: 7 }],
      overlays: [
        { placement: 5, opener: { kind: 'plugin' as const, plugin: 'acme.notes' } },
        { terminal: 8, size: 80, opener: { kind: 'shell' as const } },
      ],
      slots: [6],
    }
    assert.deepEqual(terminalsOnly(wire), {
      main: [
        p(1),
        { kind: 'split', id: 's', axis: 'row', children: [p(2), p(3)] },
        { kind: 'group', id: 'h', members: [p(4), p(5)] },
      ],
      left: [{ terminal: 6, entry: 'files' }],
      right: [],
      bottom: [{ terminal: 7 }],
      overlays: [{ terminal: 8, size: 80, opener: { kind: 'shell' } }],
    })
  })
})

describe('plugin views in a layout', () => {
  type Full = import('../src/protocol.gen.ts').Layout
  type FullItem = import('../src/protocol.gen.ts').Item
  const v = (placement: number) => ({ kind: 'view', placement }) as const
  const full = (main: Full['main'], o: Partial<Full> = {}): Full => ({ main, left: [], right: [], bottom: [], overlays: [], slots: [], ...o })
  const fullGroup = (id: string, ...m: FullItem[]): Full['main'][number] => ({ kind: 'group', id, members: m })

  it('a view is a leaf of its own: no terminal, its own key, found by its placement', async () => {
    const { allPlacements, placements, topOfView } = await import('@agentloft/sdk/layout.ts')
    const split: FullItem = { kind: 'split', id: 's', axis: 'row', children: [p(1), v(5)] }
    const l = full([split, v(6), fullGroup('g', p(2), v(7))], { left: [{ placement: 8 }], overlays: [{ placement: 9, opener: { kind: 'shell' } }], slots: [10] })
    assert.deepEqual(panes(split), [1])
    assert.deepEqual(placements(split), [5])
    assert.equal(keyOf(v(6)), 'v6')
    assert.equal(topOfView(l, 7)?.kind, 'group')
    assert.equal(topOf(l, 2)?.kind, 'group')
    assert.deepEqual(members(l), [1, 2])
    assert.deepEqual(allPlacements(l), [5, 6, 7, 8, 9, 10])
    // A view is a pane of its split: the keys move into it and out of it, as between terminals.
    assert.deepEqual(neighbour(split, 1, 'right'), { view: 5 })
    assert.equal(neighbour(split, { view: 5 }, 'left'), 1)
    assert.equal(neighbour(split, { view: 5 }, 'right'), null)
    assert.equal(neighbour(split, { view: 6 }, 'left'), null, 'a view not in it has no neighbour')
  })

  it('a view’s tab is picked by its placement: selected, its group showing it, and no terminal chosen', () => {
    const l = full([p(1), v(6), fullGroup('g', p(2), v(7))])
    const view = createView({ layout: () => l, onLayout: () => () => {}, start: 1, moved: () => {} })
    assert.deepEqual(state(view), { selected: 't1', shown: {}, focused: 1 })
    view.showView(6)
    assert.deepEqual(state(view), { selected: 'v6', shown: {}, focused: null })
    view.showView(7)
    assert.deepEqual(state(view), { selected: 'g', shown: { g: 'v7' }, focused: null })
    // Back to a terminal: chosen again.
    view.show(2)
    assert.deepEqual(state(view), { selected: 'g', shown: { g: 't2' }, focused: 2 })
    // A view nowhere in the tab row changes nothing.
    view.showView(99)
    assert.deepEqual(state(view), { selected: 'g', shown: { g: 't2' }, focused: 2 })
  })

  it('a view’s tab that goes gives way to the next tab, as a terminal’s does', () => {
    const src = { layout: full([p(1), v(6), p(3)]) }
    const listeners = new Set<() => void>()
    const view = createView({ layout: () => src.layout, onLayout: (cb) => (listeners.add(cb), () => listeners.delete(cb)), start: 1, moved: () => {} })
    view.showView(6)
    src.layout = full([p(1), p(3)])
    for (const cb of listeners) cb()
    assert.deepEqual(state(view), { selected: 't3', shown: {}, focused: 3 })
  })

  it('an open file is a leaf too: its own key, no terminal, found, picked and followed by its id', async () => {
    const { filesOf, leafKey, pagesOf, terminalsOnly, topOfFile } = await import('@agentloft/sdk/layout.ts')
    const f = (file: number) => ({ kind: 'file', file }) as const
    const split: FullItem = { kind: 'split', id: 's', axis: 'row', children: [p(1), f(5)] }
    const src = { layout: full([split, f(6), p(2)], { right: [{ file: 8 }], overlays: [{ file: 9, opener: { kind: 'shell' } }] }) }
    const l = src.layout
    assert.deepEqual([filesOf(split), filesOf(l.right[0]!), filesOf(l.overlays[0]!), pagesOf(split)], [[5], [8], [9], []])
    assert.deepEqual([keyOf(f(6)), leafKey({ file: 6 })], ['f6', 'f6'])
    assert.equal(topOfFile(l, 5), l.main[0])
    assert.equal(topOfFile(l, 8), null, 'a panel is not the tab row')
    assert.deepEqual(neighbour(split, 1, 'right'), { file: 5 })
    assert.equal(neighbour(split, { file: 5 }, 'left'), 1)
    assert.deepEqual(terminalsOnly(l), { main: [p(1), p(2)], left: [], right: [], bottom: [], overlays: [] })

    const listeners = new Set<() => void>()
    const view = createView({ layout: () => src.layout, onLayout: (cb) => (listeners.add(cb), () => listeners.delete(cb)), start: 2, moved: () => {} })
    view.showFile(6)
    assert.deepEqual(state(view), { selected: 'f6', shown: {}, focused: null })
    // It joins a group: the view follows it there.
    src.layout = full([split, fullGroup('g', p(2), f(6))])
    for (const cb of listeners) cb()
    assert.equal(state(view).selected, 'g')
  })

  it('the terminal on show: the one chosen last of those the tab draws, also while a panel or another pane is chosen', () => {
    const r = (room: number) => ({ kind: 'room', room }) as const
    const split: FullItem = { kind: 'split', id: 's', axis: 'row', children: [p(1), p(2), r(7)] }
    const src = { layout: full([split, fullGroup('g', p(3), p(4)), r(8), p(5)], { right: [{ terminal: 9 }] }) }
    const listeners = new Set<() => void>()
    const set = (l: typeof src.layout) => {
      src.layout = l
      for (const cb of listeners) cb()
    }
    const view = createView({ layout: () => src.layout, onLayout: (cb) => (listeners.add(cb), () => listeners.delete(cb)), start: null, moved: () => {} })
    const told: (number | null)[] = []
    view.onChange(() => told.at(-1) !== view.shownTab && told.push(view.shownTab))
    assert.equal(view.shownTab, 1)
    view.show(2)
    // The keys go to a panel, then to the room beside it: the split still shows what was chosen last.
    view.show(9)
    assert.deepEqual([view.focused, view.shownTab], [9, 2])
    view.showRoom(7)
    assert.deepEqual([view.focused, view.shownTab], [null, 2])
    // A group draws one member.
    view.show(4)
    assert.equal(view.shownTab, 4)
    view.show(3)
    // A tab with no terminal, and back to the split by its room.
    view.showRoom(8)
    assert.equal(view.shownTab, null)
    view.showRoom(7)
    assert.equal(view.shownTab, 2)
    // It closes: the other one the tab draws.
    set(full([{ kind: 'split', id: 's', axis: 'row', children: [p(1), r(7)] }, p(5)], { right: [{ terminal: 9 }] }))
    assert.deepEqual([view.focused, view.shownTab], [null, 1])
    view.showRoom(7)
    set(full([p(5), r(7), { kind: 'split', id: 's', axis: 'row', children: [p(1), r(8)] }], { right: [{ terminal: 9 }] }))
    view.showRoom(7)
    assert.equal(view.shownTab, null)
    view.show(5)
    assert.deepEqual(told, [2, 4, 3, null, 2, 1, null, 5])
  })
})
