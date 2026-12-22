import { describe, expect, it } from 'vitest'
import { Opens } from './opens.ts'

describe('opens a minute', () => {
  it('lets a view open the popover 5 times a minute, then again a minute after its first', () => {
    const o = new Opens()
    for (let i = 0; i < 5; i++) expect(o.take(7, 1000 + i)).toBe(true)
    expect(o.take(7, 2000)).toBe(false)
    expect(o.take(7, 60_999)).toBe(false)
    expect(o.take(7, 61_000)).toBe(true)
  })

  it('counts each view on its own', () => {
    const o = new Opens()
    for (let i = 0; i < 5; i++) o.take(7, i)
    expect(o.take(8, 10)).toBe(true)
  })

  it('does not count a refused open', () => {
    const o = new Opens()
    for (let i = 0; i < 5; i++) o.take(7, i)
    for (let i = 0; i < 100; i++) o.take(7, 100 + i)
    expect(o.take(7, 60_000)).toBe(true)
  })
})
