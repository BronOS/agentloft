import { describe, expect, it } from 'vitest'
import { createPool, MAX_CONTEXTS, type Lease } from './pool.ts'

/** Stands in for the views: counts the WebGL contexts alive and the most there ever were at once. */
function views() {
  let live = 0
  let most = 0
  const held = new Map<number, boolean>()
  const view = (id: number, ok = true) => ({
    grant: () => {
      if (!ok) return false
      live++
      most = Math.max(most, live)
      held.set(id, true)
      return true
    },
    revoke: () => {
      live--
      held.set(id, false)
    },
  })
  return { view, held, live: () => live, most: () => most }
}

describe('pool', () => {
  it('contexts are bounded', () => {
    const v = views()
    const pool = createPool()
    const leases: Lease[] = []
    for (let i = 0; i < 20; i++) leases.push(pool.take(v.view(i)))
    expect(MAX_CONTEXTS).toBe(12)
    expect(v.most()).toBe(12)
    expect(pool.live).toBe(12)
    // The newest views draw with WebGL; the least recently visible fell back to the DOM renderer.
    for (let i = 0; i < 8; i++) expect(v.held.get(i), `view ${i}`).toBe(false)
    for (let i = 8; i < 20; i++) expect(v.held.get(i), `view ${i}`).toBe(true)

    // A view seen again takes a context back, from the least recently seen holder.
    leases[0]!.seen()
    expect(v.held.get(0)).toBe(true)
    expect(v.held.get(8)).toBe(false)
    expect(v.most()).toBe(12)

    // A released context goes to the most recently seen view that waits for one.
    leases[3]!.seen()
    leases[5]!.seen()
    expect(v.held.get(5)).toBe(true)
    leases[19]!.release()
    expect(v.live()).toBe(12)
    expect(pool.live).toBe(12)
    for (const l of leases) l.release()
    expect(v.live()).toBe(0)
    expect(pool.live).toBe(0)
    expect(v.most()).toBe(12)
  })

  it('a lost context is not taken back by the view that lost it until it is seen again', () => {
    const v = views()
    const pool = createPool(2)
    const a = pool.take(v.view(1))
    const b = pool.take(v.view(2))
    const c = pool.take(v.view(3))
    expect(v.held.get(1)).toBe(false)
    // The browser took view 3's context: it falls back to the DOM, and the waiting view 1 gets the room.
    v.held.set(3, false)
    c.lost()
    expect(c.held).toBe(false)
    expect(v.held.get(1)).toBe(true)
    expect(pool.live).toBe(2)
    b.release()
    a.release()
    c.release()
    expect(pool.live).toBe(0)
  })

  it('a renewed context takes the place of the one before, and one that cannot be made leaves its place', () => {
    const v = views()
    const pool = createPool(2)
    const a = pool.take(v.view(1))
    let works = true
    const flaky = v.view(2)
    const b = pool.take({ ...flaky, grant: () => works && flaky.grant() })
    const c = pool.take(v.view(3))
    a.seen()
    b.seen()
    expect([a.held, b.held, c.held]).toEqual([true, true, false])
    a.renew()
    expect(a.held).toBe(true)
    // One without a context gets none by this.
    c.renew()
    expect(c.held).toBe(false)
    expect([v.live(), v.most(), pool.live]).toEqual([2, 2, 2])
    works = false
    b.renew()
    expect([b.held, c.held]).toEqual([false, true])
    expect([v.live(), v.most(), pool.live]).toEqual([2, 2, 2])
  })

  it('a view that cannot make a context holds none and counts for none', () => {
    const v = views()
    const pool = createPool(2)
    const a = pool.take(v.view(1, false))
    expect(a.held).toBe(false)
    expect(pool.live).toBe(0)
    a.release()
  })
})
