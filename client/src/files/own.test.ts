import { describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '@agentloft/sdk/protocol.gen.ts'
import { exceptOwn, type Draft, type Drafts } from './drafts.ts'
import { ownOf, whereIs } from './names.ts'

const PATH = 'plugin://bronos.vault/k1/Staging/server.pem'

describe('a file a plugin keeps itself', () => {
  it('is said by the plugin that keeps it and where it is there, never by its address', () => {
    expect(ownOf(PATH)).toEqual({ plugin: 'bronos.vault', within: 'Staging', name: 'server.pem' })
    expect(ownOf('plugin://bronos.vault/k1/a.txt')).toEqual({ plugin: 'bronos.vault', within: null, name: 'a.txt' })
    const plugins = [{ id: 'bronos.vault', name: 'Vault' }] as unknown as PluginInfo[]
    expect(whereIs(PATH, plugins)).toEqual({ dir: 'Vault › Staging › ', name: 'server.pem', whole: 'Vault › Staging › server.pem' })
    expect(whereIs('docs/a.md', plugins)).toEqual({ dir: 'docs/', name: 'a.md', whole: 'docs/a.md' })
    for (const path of ['docs/plugin://x/k/a', '/plugin://x/k/a', 'plugin:/x/k/a']) expect(ownOf(path)).toBeNull()
  })

  it('has no draft in the browser: nothing of it is put, left or looked for there', async () => {
    const all = { warm: vi.fn(), put: vi.fn(async () => true), remove: vi.fn(async () => {}), claim: vi.fn(async () => null), follow: vi.fn(async () => {}), leave: vi.fn(async () => {}) } satisfies Drafts
    const drafts = exceptOwn(all)
    const draft = (path: string): Draft => ({ project: 'p' as never, path, text: 'x', revision: 'r', lineEnds: 'lf', bom: false, time: 0 })
    expect(await drafts.put(draft(PATH))).toBe(false)
    await drafts.leave(draft(PATH))
    await drafts.remove('p', PATH)
    expect(await drafts.claim({ project: 'p', path: PATH })).toBeNull()
    for (const f of [all.put, all.leave, all.remove, all.claim]) expect(f).not.toHaveBeenCalled()
    expect(await drafts.put(draft('a.md'))).toBe(true)
  })
})
