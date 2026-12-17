import { describe, expect, it } from 'vitest'
import { createPending, dropMove, dropSpot, reordered } from './drag.ts'

describe('dropping a tab', () => {
  it('lands before the first tab whose middle is past the pointer, else last', () => {
    const mids = [50, 150, 250]
    expect(dropSpot(mids, 10)).toBe(0)
    expect(dropSpot(mids, 120)).toBe(1)
    expect(dropSpot(mids, 900)).toBe(3)
  })
  it('asks for no move when the tab would stay where it is', () => {
    const order = ['a', 'b', 'c']
    expect(dropMove(order, 'b', 1)).toBeNull()
    expect(dropMove(order, 'b', 2)).toBeNull()
    expect(dropMove(order, 'b', 0)).toEqual({ before: 'a' })
    expect(dropMove(order, 'a', 3)).toEqual({ before: null })
    expect(reordered(order, 'a', null)).toEqual(['b', 'c', 'a'])
  })
})

describe('the row after a drop', () => {
  it('a drop waits for its rev', () => {
    const pending = createPending()
    const layout = ['a', 'b', 'c']
    const settle = pending.drop(layout, 'c', 'a')
    // Shown at once, before any answer.
    expect(pending.order(layout, 4)).toEqual(['c', 'a', 'b'])
    // The answer: the move is in rev 6. A layout from before it (another window's change, rev 5) must not undo it.
    settle(6)
    expect(pending.order(layout, 5)).toEqual(['c', 'a', 'b'])
    // A tab opened meanwhile shows too, at the end.
    expect(pending.order([...layout, 'd'], 5)).toEqual(['c', 'a', 'b', 'd'])
    // The layout that holds the move: from here the layout's own order counts.
    expect(pending.order(['c', 'a', 'b'], 6)).toEqual(['c', 'a', 'b'])
    expect(pending.order(['b', 'c', 'a'], 7)).toEqual(['b', 'c', 'a'])
  })
  it('a refused drop goes back to the layout', () => {
    const pending = createPending()
    const settle = pending.drop(['a', 'b'], 'b', 'a')
    settle(null)
    expect(pending.order(['a', 'b'], 3)).toEqual(['a', 'b'])
  })
})
