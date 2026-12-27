import type { Zone } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { AT, fit, lineAt, startAt, type Sizing } from './room.ts'

/** Panels with something in each, all shown; the sizes make round numbers. */
const window = (width: number, o: Partial<Omit<Sizing, 'size' | 'open' | 'pins'>> & { height?: number; open?: Zone[]; pins?: Zone[] } = {}): Sizing => ({
  size: { width, height: o.height ?? 1000, head: 76 },
  least: o.least ?? { on: true, width: 720, height: 300 },
  at: o.at ?? { left: 0.2, bottom: 0.7, right: 0.7 },
  strips: o.strips ?? new Set(['left', 'bottom', 'right']),
  open: new Set(o.open ?? ['left', 'bottom', 'right']),
  pins: new Set(o.pins),
  over: o.over ?? null,
})
const places = (s: Sizing) => {
  const f = fit(s)
  return [f.left, f.bottom, f.right]
}

describe('where a panel is', () => {
  it('beside the centre while there is room; the right one goes first, then the left', () => {
    // 20% and 30% and two gaps: the centre has half the window less 16.
    expect(places(window(1472))).toEqual(['beside', 'beside', 'beside'])
    expect(places(window(1470))).toEqual(['beside', 'beside', 'away'])
    // The right strip (44) stays, and the left panel has its least width: 160, its strip and a gap.
    expect(places(window(976))).toEqual(['beside', 'beside', 'away'])
    expect(places(window(975))).toEqual(['away', 'beside', 'away'])
  })

  it('the bottom one goes by height, whatever the width', () => {
    // 30% of the height, a gap, and the title and tab rows.
    expect(places(window(1600, { height: 549 }))).toEqual(['beside', 'beside', 'beside'])
    expect(places(window(1600, { height: 547 }))).toEqual(['beside', 'away', 'beside'])
  })

  it('what is not shown takes nothing but its strip, and no strip only a gap', () => {
    expect(places(window(1100, { open: ['right'] }))).toEqual([null, null, 'away'])
    expect(places(window(1105, { open: ['right'] }))).toEqual([null, null, 'beside'])
    expect(places(window(1100, { open: ['right'], strips: new Set(['right']) }))).toEqual([null, null, 'beside'])
  })

  it('a panel takes at least its least width, however small its part is', () => {
    const at = { left: 0.1, bottom: 0.7, right: 0.9 }
    // 160 and the strip and a gap at one side, the strip at the other.
    expect(fit(window(976, { at, open: ['left'] })).left).toBe('beside')
    expect(fit(window(975, { at, open: ['left'] })).left).toBe('away')
  })

  it('a pinned one stays, and the other makes room for it', () => {
    expect(places(window(1100, { pins: ['right'] }))).toEqual(['away', 'beside', 'beside'])
    expect(places(window(700, { height: 400, pins: ['left', 'bottom', 'right'] }))).toEqual(['beside', 'beside', 'beside'])
  })

  it('switched off, all that is shown stays, except on a phone', () => {
    const least = { on: false, width: 720, height: 300 }
    expect(places(window(600, { least, height: 300 }))).toEqual(['beside', 'beside', 'beside'])
    expect(places(window(599, { least }))).toEqual(['away', 'away', 'away'])
  })

  it('one the person opened is over the centre while there is no room for it, and beside it once there is', () => {
    expect(places(window(1100, { over: 'right' }))).toEqual(['beside', 'beside', 'over'])
    expect(places(window(1100, { over: 'left', open: ['left', 'right'] }))).toEqual(['beside', null, 'away'])
    expect(places(window(1600, { over: 'right' }))).toEqual(['beside', 'beside', 'beside'])
    expect(places(window(1100, { over: 'right', open: ['left'] }))).toEqual(['beside', null, null])
  })

  it('on a phone one covers the centre, open in a wide window or not, pinned or not', () => {
    expect(places(window(599, { pins: ['left'] }))).toEqual(['away', 'away', 'away'])
    expect(places(window(390, { over: 'bottom', open: ['left'] }))).toEqual(['away', 'over', null])
  })
})

const atStart = (width: number) => fit(window(width, { open: ['left', 'right'], at: { ...AT, left: startAt('left', width) } }))

describe('a panel’s line', () => {
  it('starts at 28% of the window, the left one with at most 260 px beside its strip', () => {
    expect([startAt('right', 1512), startAt('bottom', 1512)]).toEqual([AT.right, AT.bottom])
    expect(startAt('left', 1512) * 1512).toBeCloseTo(304, 6)
    // No wider than it was in a small window, and never under the least part.
    expect([startAt('left', 1000), startAt('left', 5000)]).toEqual([AT.left, 0.1])
    // So a page at the right has room beside the tree from this width on.
    expect(atStart(1450)).toMatchObject({ left: 'beside', right: 'beside' })
    expect(atStart(1440)).toMatchObject({ left: 'beside', right: 'away' })
  })

  it('takes 10% to 60% of the window', () => {
    const s = window(9000, { height: 9000 })
    expect([lineAt(s, 'left', 0), lineAt(s, 'left', 1)]).toEqual([0.1, 0.6])
    expect([lineAt(s, 'right', 1), lineAt(s, 'right', 0)]).toEqual([0.9, 0.4])
    expect([lineAt(s, 'bottom', 1), lineAt(s, 'bottom', 0)]).toEqual([0.9, 0.4])
    expect(lineAt(s, 'left', AT.left)).toBe(AT.left)
  })

  it('stops where the centre is at its minimum, and the panel is still beside it there', () => {
    for (const side of ['left', 'bottom', 'right'] as const)
      for (let width = 1473; width < 1700; width += 7) {
        const s = window(width, { height: 700 })
        const at = lineAt(s, side, side === 'left' ? 1 : 0)
        const there = { ...s, at: { ...s.at, [side]: at } }
        expect(fit(there)).toEqual({ left: 'beside', bottom: 'beside', right: 'beside' })
        const part = side === 'left' ? at : 1 - at
        const centre = side === 'bottom' ? 700 - 76 - part * 700 - 8 : width - (side === 'left' ? 0.3 : 0.2) * width - part * width - 16
        expect(centre).toBeCloseTo(side === 'bottom' ? 300 : 720, 6)
      }
  })

  it('goes on when the panel is pinned or over the centre, or nothing makes room', () => {
    expect(lineAt(window(1500, { pins: ['right'] }), 'right', 0)).toBe(0.4)
    expect(lineAt(window(1100, { over: 'right' }), 'right', 0)).toBe(0.4)
    expect(lineAt(window(1500, { least: { on: false, width: 720, height: 300 } }), 'right', 0)).toBe(0.4)
  })
})
