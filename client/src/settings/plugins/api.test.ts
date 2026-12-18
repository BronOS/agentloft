import { describe, expect, it } from 'vitest'
import { sessionApi } from './api.ts'

const recorder = () => {
  const calls: [string, unknown][] = []
  const answers: Record<string, unknown> = { 'plugin.status': { hosts: [] }, 'plugin.log': { lines: ['a'] }, 'plugin.settings.grant': { permission: { key: 'k' } } }
  const api = sessionApi({ call: (m: string, p: unknown) => (calls.push([m, p]), Promise.resolve(answers[m] ?? {})) } as never)
  return { api, calls }
}

describe('sessionApi', () => {
  it('leaves out what is not given, never sends it as undefined', async () => {
    const { api, calls } = recorder()
    await api.restart('dev.x.a')
    await api.settingsGet('dev.x.a')
    await api.log('dev.x.a')
    await api.grant('dev.x.a', 'lsp', 'gopls', undefined)
    await api.visibility('dev.x.a', 'p1', false)
    await api.indexList()
    expect(calls).toEqual([
      ['plugin.restart', { plugin: 'dev.x.a' }],
      ['plugin.settings.get', { plugin: 'dev.x.a' }],
      ['plugin.log', { plugin: 'dev.x.a' }],
      ['plugin.settings.grant', { plugin: 'dev.x.a', key: 'lsp', value: 'gopls' }],
      ['plugin.visibility', { plugin: 'dev.x.a', project: 'p1', guests: false }],
      ['plugin.index.list', {}],
    ])
    for (const [, p] of calls) expect(Object.values(p as object)).not.toContain(undefined)
  })

  it('passes a project, an approval and a preview as the protocol names them; returns the parts the screens use', async () => {
    const { api, calls } = recorder()
    expect(await api.grantPreview('dev.x.a', 'lsp', 'gopls', 'p1')).toEqual({ key: 'k' })
    await api.grant('dev.x.a', 'lsp', 'gopls', 'p1', 'ap1')
    await api.settingsSet('dev.x.a', 'base', null, 'p1')
    await api.enable('dev.x.a', null, true)
    expect(await api.log('dev.x.a', 50)).toEqual(['a'])
    expect(await api.status('dev.x.a')).toEqual([])
    expect(calls).toEqual([
      ['plugin.settings.grant', { plugin: 'dev.x.a', key: 'lsp', value: 'gopls', project: 'p1', preview: true }],
      ['plugin.settings.grant', { plugin: 'dev.x.a', key: 'lsp', value: 'gopls', project: 'p1', approval: 'ap1' }],
      ['plugin.settings.set', { plugin: 'dev.x.a', key: 'base', value: null, project: 'p1' }],
      ['plugin.enable', { plugin: 'dev.x.a', project: null, on: true }],
      ['plugin.log', { plugin: 'dev.x.a', lines: 50 }],
      ['plugin.status', { plugin: 'dev.x.a' }],
    ])
  })
})
