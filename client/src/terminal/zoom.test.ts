import { describe, expect, it } from 'vitest'
import { createZoom } from './zoom.ts'

/** A device's storage, shared by its windows and kept across reloads. */
function storage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    size: () => m.size,
  }
}

describe('zoom', () => {
  it('one step for the window', () => {
    const device = storage()
    const a = createZoom(device)
    const b = createZoom(device)
    let told = 0
    a.onChange(() => told++)
    // Both windows show the project.
    expect(a.size('p1', 13)).toBe(13)
    expect(b.size('p1', 13)).toBe(13)

    a.bigger('p1')
    a.bigger('p1')
    expect(a.size('p1', 13)).toBe(15)
    expect(told).toBe(2)
    // Every terminal of this window, whatever the setting, takes the same step.
    expect(a.size('p1', 20)).toBe(22)
    // Another window open now keeps its own size, and another project here is untouched.
    expect(b.size('p1', 13)).toBe(13)
    expect(a.size('p2', 13)).toBe(13)

    // A reload of this window comes back at the same step.
    const reloaded = createZoom(device)
    expect(reloaded.size('p1', 13)).toBe(15)

    // Within 8 to 32: past the top, one step smaller shows at once.
    for (let i = 0; i < 40; i++) reloaded.bigger('p1')
    expect(reloaded.size('p1', 13)).toBe(32)
    reloaded.smaller('p1')
    expect(reloaded.size('p1', 13)).toBe(31)
    for (let i = 0; i < 40; i++) reloaded.smaller('p1')
    expect(reloaded.size('p1', 13)).toBe(8)
    // A setting changed later is still clamped.
    expect(reloaded.size('p1', 40)).toBe(32)

    reloaded.normal('p1')
    expect(reloaded.size('p1', 13)).toBe(13)
    expect(device.size()).toBe(0)
    expect(createZoom(device).size('p1', 13)).toBe(13)
  })

  it('without storage it still zooms, for this page only', () => {
    const z = createZoom(null)
    z.bigger('p1')
    expect(z.size('p1', 13)).toBe(14)
  })
})
