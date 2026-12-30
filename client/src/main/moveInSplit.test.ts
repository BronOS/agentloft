import type { Item, Top } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { moveInSplit } from './moveInSplit.ts'

const pane = (terminal: number): Item => ({ kind: 'pane', terminal })
const split = (id: string, axis: 'row' | 'column', ...children: Item[]): Item => ({ kind: 'split', id, axis, children })
const main = (...tops: Top[]) => ({ main: tops })

describe('a pane moved along its split', () => {
  it('goes past the pane next to it, and nowhere at the end or across the axis', () => {
    const l = main(split('s', 'row', pane(1), { kind: 'view', placement: 5 }, pane(2)))
    expect(moveInSplit(l, 1, 'right')).toEqual({ item: { kind: 'terminal', terminal: 1 }, to: { kind: 'beside', pane: { view: 5 }, side: 'right' } })
    expect(moveInSplit(l, { view: 5 }, 'left')).toEqual({ item: { kind: 'view', placement: 5 }, to: { kind: 'beside', pane: 1, side: 'left' } })
    expect(moveInSplit(l, 1, 'left')).toBeNull()
    expect(moveInSplit(l, 2, 'right')).toBeNull()
    expect(moveInSplit(l, 1, 'down')).toBeNull()
  })

  it('past a split: that split goes to its other side', () => {
    const l = main(split('s', 'row', pane(1), split('c', 'column', pane(2), pane(3))))
    expect(moveInSplit(l, 1, 'right')).toEqual({ item: { kind: 'node', node: 'c' }, to: { kind: 'beside', pane: 1, side: 'left' } })
    // A pane of the inner split moves in that one alone.
    expect(moveInSplit(l, 2, 'down')).toEqual({ item: { kind: 'terminal', terminal: 2 }, to: { kind: 'beside', pane: 3, side: 'down' } })
    expect(moveInSplit(l, 2, 'left')).toBeNull()
  })

  it('in a group’s split too, and never for a tab or a group’s plain member', () => {
    const l = main(pane(9), { kind: 'group', id: 'g', members: [pane(8), split('s', 'column', pane(1), pane(2))] })
    expect(moveInSplit(l, 2, 'up')).toEqual({ item: { kind: 'terminal', terminal: 2 }, to: { kind: 'beside', pane: 1, side: 'up' } })
    expect(moveInSplit(l, 8, 'right')).toBeNull()
    expect(moveInSplit(l, 9, 'right')).toBeNull()
  })
})
