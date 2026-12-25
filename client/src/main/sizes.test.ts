import { describe, expect, it } from 'vitest'
import { loadPanels, loadRestore, savePanels, saveRestore, sizesFor, untold, type KeyStore } from './sizes.ts'

/** A browser's storage, as far as the window uses it. */
function memory(): KeyStore & { keys(): string[] } {
  const m = new Map<string, string>()
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    keys: () => [...m.keys()],
  }
}

describe('sizes', () => {
  it('keeps each project its own sizes', () => {
    const store = memory()
    sizesFor('p1', store).set('bottom', 0.7)
    sizesFor('p2', store).set('bottom', 0.6)
    expect(sizesFor('p1', store).get('bottom', 0.5)).toBe(0.7)
    expect(sizesFor('p2', store).get('bottom', 0.5)).toBe(0.6)
    expect(sizesFor('p3', store).get('bottom', 0.5)).toBe(0.5)
  })

  it('two windows do not follow each other; the next start reads the last one written', () => {
    const store = memory()
    const a = sizesFor('p1', store)
    const b = sizesFor('p1', store)
    a.set('right', 0.8)
    expect(b.get('right', 0.75)).toBe(0.75)
    b.set('right', 0.6)
    expect(a.get('right', 0.75)).toBe(0.8)
    expect(sizesFor('p1', store).get('right', 0.75)).toBe(0.6)
  })

  it('a window writing one size keeps what another wrote of the others', () => {
    const store = memory()
    const a = sizesFor('p1', store)
    const b = sizesFor('p1', store)
    a.set('bottom', 0.7)
    b.set('right', 0.6)
    const next = sizesFor('p1', store)
    expect([next.get('bottom', 0), next.get('right', 0)]).toEqual([0.7, 0.6])
  })

  it('reads nonsense as nothing stored', () => {
    const store = memory()
    sizesFor('p1', store).set('bottom', 0.7)
    for (const k of store.keys()) store.setItem(k, '{"sizes":{"bottom":"wide","right":7}}')
    expect(sizesFor('p1', store).get('bottom', 0.5)).toBe(0.5)
    expect(sizesFor('p1', store).get('right', 0.5)).toBe(0.5)
    for (const k of store.keys()) store.setItem(k, 'not json')
    expect(sizesFor('p1', store).get('bottom', 0.5)).toBe(0.5)
  })

  it('works without storage', () => {
    const s = sizesFor('p1', null)
    s.set('bottom', 0.7)
    expect(s.get('bottom', 0.5)).toBe(0.7)
  })
})

describe('the view this device last saw', () => {
  it('is kept per project', () => {
    const store = memory()
    saveRestore('p1', { shown: { n1: 't4' }, focused: 4 }, store)
    expect(loadRestore('p1', store)).toEqual({ shown: { n1: 't4' }, focused: 4 })
    expect(loadRestore('p2', store)).toBeUndefined()
  })

  it('keeps the sizes when saved', () => {
    const store = memory()
    sizesFor('p1', store).set('bottom', 0.7)
    saveRestore('p1', { shown: {}, focused: null }, store)
    expect(sizesFor('p1', store).get('bottom', 0.5)).toBe(0.7)
  })
})

describe('what the panels showed', () => {
  const shown = { hidden: ['bottom'], pinned: ['right'], on: { right: ['w1', 't2'] }, shares: { w1: 0.25, t2: 0.75 } }

  it('is kept per project, beside the sizes', () => {
    const store = memory()
    sizesFor('p1', store).set('left', 0.3)
    savePanels('p1', shown, store)
    expect(loadPanels('p1', store)).toEqual(shown)
    expect(loadPanels('p2', store)).toEqual({ hidden: [], pinned: [], on: {}, shares: {} })
    expect(sizesFor('p1', store).get('left', 0.25)).toBe(0.3)
    expect(sizesFor('p1', store).get('right', 0.75)).toBe(0.75)
  })

  it('what an earlier version stored still loads: its sizes and hidden panels', () => {
    const store = memory()
    store.setItem('agentloft.window.p1', JSON.stringify({ sizes: { bottom: 0.7 }, told: [3], hidden: ['bottom'] }))
    expect(loadPanels('p1', store)).toEqual({ hidden: ['bottom'], pinned: [], on: {}, shares: {} })
    expect(sizesFor('p1', store).get('bottom', 0.5)).toBe(0.7)
  })

  it('a stored value of another shape is left out, and the rest loads', () => {
    const store = memory()
    store.setItem('agentloft.window.p1', JSON.stringify({ hidden: ['left', 4], pinned: [1, 'left'], on: { left: ['t1', 2, null], right: 'w3' }, shares: { t1: 0.5, t2: 0, t3: 'x', t4: 7 } }))
    expect(loadPanels('p1', store)).toEqual({ hidden: ['left'], pinned: ['left'], on: { left: ['t1'] }, shares: { t1: 0.5 } })
  })
})

describe('misplaced terminals', () => {
  it('are told once each', () => {
    const store = memory()
    expect(untold('p1', [3, 4], store)).toEqual([3, 4])
    expect(untold('p1', [3, 4], store)).toEqual([])
    expect(untold('p1', [3, 4, 5], store)).toEqual([5])
    expect(untold('p2', [3], store)).toEqual([3])
  })

  it('forget the terminals the daemon no longer names', () => {
    const store = memory()
    untold('p1', [3, 4], store)
    untold('p1', [], store)
    expect(store.keys().map((k) => store.getItem(k)).join('')).not.toMatch(/\b3\b/)
  })
})
