import { clientDefaults } from '@agentloft/sdk/client-settings.ts'
import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'agentloft.client'
const daemon = { theme: 'sage', scheme: 'dark', termFont: 'Menlo', termSize: 16, cursorBlink: true, closeButton: 'right', overlaySize: 70, keyPreset: { mac: 'ctrlShift', other: 'ctrlShift' }, pluginKeys: [] } as unknown as Settings

/** The module as a fresh window loads it; `app`: the desktop app's bridge. */
async function load(app?: object) {
  vi.resetModules()
  if (app) (globalThis as { agentloft?: object }).agentloft = { platform: 'linux', ...app }
  return import('./own.ts')
}

beforeEach(() => localStorage.clear())
afterEach(() => void delete (globalThis as { agentloft?: object }).agentloft)

describe('a browser’s own settings', () => {
  it('start with the daemon’s, once, and then are its own', async () => {
    const first = await load()
    expect(first.own().termSize).toBe(13)
    first.seedOwn(daemon)
    expect(first.own()).toMatchObject({ theme: 'sage', termSize: 16, closeButton: 'right', overlaySize: 70, preset: 'ctrlShift' })
    first.setOwn({ termSize: 15 })
    first.seedOwn(daemon)
    expect(first.own().termSize).toBe(15)
    expect((await load()).own().termSize).toBe(15)
  })

  it('follow another window of this browser', async () => {
    const { own } = await load()
    localStorage.setItem(KEY, JSON.stringify({ ...clientDefaults(false), termSize: 20 }))
    dispatchEvent(new StorageEvent('storage', { key: KEY }))
    expect(own().termSize).toBe(20)
  })

  it('are drawn in the last look until there are any', async () => {
    localStorage.setItem('agentloft.theme', 'sage')
    localStorage.setItem('agentloft.scheme', 'dark')
    expect((await load()).own()).toMatchObject({ theme: 'sage', scheme: 'dark' })
  })
})

describe('in the desktop app', () => {
  it('the app keeps them: nothing is started before it answers, and its answer wins over the storage', async () => {
    localStorage.setItem(KEY, JSON.stringify({ termSize: 11 }))
    let answer!: (s: unknown) => void
    let tell!: (s: unknown) => void
    const set = vi.fn(() => Promise.resolve())
    const m = await load({ clientSettings: () => new Promise((r) => (answer = r)), setClientSettings: set, onClientSettings: (cb: typeof tell) => ((tell = cb), () => {}) })
    m.seedOwn(daemon)
    expect(set).not.toHaveBeenCalled()
    answer({ ...clientDefaults(false), termSize: 18 })
    await vi.waitFor(() => expect(m.own().termSize).toBe(18))
    m.seedOwn(daemon)
    expect(set).not.toHaveBeenCalled()
    m.setOwn({ overlaySize: 60 })
    expect(set).toHaveBeenCalledWith({ overlaySize: 60 })
    tell({ ...clientDefaults(false), termSize: 9 })
    expect(m.own().termSize).toBe(9)
  })

  it('an app with none yet gets the daemon’s', async () => {
    const set = vi.fn(() => Promise.resolve())
    const m = await load({ clientSettings: () => Promise.resolve(null), setClientSettings: set, onClientSettings: () => () => {} })
    await Promise.resolve()
    m.seedOwn(daemon)
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ termSize: 16, preset: 'ctrlShift' }))
  })
})
