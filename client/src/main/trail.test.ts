import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { beforeEach, describe, expect, it } from 'vitest'
import { forgetTrails, shownBy, trailOf, wentTo } from './trail.ts'

const l: Layout = {
  main: [{ kind: 'pane', terminal: 1 }, { kind: 'group', id: 'g', members: [{ kind: 'pane', terminal: 2 }, { kind: 'view', placement: 6 }] }],
  left: [],
  right: [{ page: 8 }],
  bottom: [],
  overlays: [],
  slots: [],
}

beforeEach(() => {
  localStorage.clear()
  forgetTrails()
})

describe('the trail', () => {
  it('has each tab once, the latest first, and outlives the page', () => {
    for (const t of [1, 2, 1]) wentTo('p1', t, false)
    wentTo('p2', 9, false)
    expect(trailOf('p1', false)).toEqual(['t1', 't2'])
    forgetTrails()
    expect(trailOf('p1', false)).toEqual(['t1', 't2'])
  })

  it('a guest’s is only in the page', () => {
    wentTo('p1', 1, true)
    expect(trailOf('p1', true)).toEqual(['t1'])
    forgetTrails()
    expect(trailOf('p1', true)).toEqual([])
  })
})

describe('what an address shows', () => {
  it('the tab it names, wherever the layout holds it', () => {
    expect(shownBy({ terminal: 2 }, l, ['t1'])).toEqual({ terminal: 2 })
    expect(shownBy({ web: 8 }, l, ['t1'])).toEqual({ web: 8 })
  })
  it('names none, or one that is gone: the latest that is still in the tab row', () => {
    expect(shownBy({}, l, ['t9', 'w8', 'v6', 't1'])).toEqual({ view: 6 })
    expect(shownBy({ web: 9 }, l, ['w9', 't2'])).toEqual({ terminal: 2 })
    expect(shownBy({}, l, [])).toEqual({})
  })
})
