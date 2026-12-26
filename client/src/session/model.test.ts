import type { ActionInfo, FileInfo, PluginInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { snapshot } from '../../test/daemon-stub.ts'
import { apply, fromSnapshot } from './model.ts'

const plugin = (id: string, version = '1.0.0') => ({ id, name: id, version }) as unknown as PluginInfo
const view = (placement: number, title = 'Review') => ({ placement, project: 'p1', plugin: 'dev.x.review', title }) as unknown as ViewInfo
const action = (owner: string, name: string, label = 'Go') => ({ plugin: owner, action: name, place: 'palette', label, targets: [] }) as ActionInfo
const file = (path: string, generation: number): FileInfo => ({ id: 3, project: 'p1', path, opener: { kind: 'card' }, preview: true, generation })

describe('the plugins in the model', () => {
  it('starts from the snapshot: a guest reads no plugins', () => {
    const m = fromSnapshot(snapshot({ plugins: [plugin('dev.x.a')], views: [view(4)], actions: [action('dev.x.a', 'run')] }))
    expect(m.plugins?.map((p) => p.id)).toEqual(['dev.x.a'])
    expect(m.views[4]?.title).toBe('Review')
    expect(m.actions).toHaveLength(1)
    expect(fromSnapshot(snapshot({ plugins: null, actions: null })).plugins).toBeNull()
    expect(fromSnapshot(snapshot({ plugins: null, actions: null })).actions).toEqual([])
  })

  it('a plugin is replaced in place or added; a removed one takes its actions with it', () => {
    let m = fromSnapshot(snapshot({ plugins: [plugin('dev.x.a'), plugin('dev.x.b')], actions: [action('dev.x.a', 'run'), action('dev.x.b', 'run')] }))
    m = apply(m, { topic: 'plugin.changed', data: { plugin: plugin('dev.x.a', '2.0.0') } })
    expect(m.plugins?.map((p) => `${p.id}@${p.version}`)).toEqual(['dev.x.a@2.0.0', 'dev.x.b@1.0.0'])
    m = apply(m, { topic: 'plugin.changed', data: { plugin: plugin('dev.x.c') } })
    expect(m.plugins?.map((p) => p.id)).toEqual(['dev.x.a', 'dev.x.b', 'dev.x.c'])
    m = apply(m, { topic: 'plugin.removed', data: { plugin: 'dev.x.a' } })
    expect(m.plugins?.map((p) => p.id)).toEqual(['dev.x.b', 'dev.x.c'])
    expect(m.actions.map((a) => a.plugin)).toEqual(['dev.x.b'])
  })

  it('an action is keyed by its plugin and name', () => {
    let m = fromSnapshot(snapshot({ actions: [action('dev.x.a', 'run')] }))
    m = apply(m, { topic: 'action.changed', data: action('dev.x.a', 'run', 'Run again') })
    m = apply(m, { topic: 'action.changed', data: action('dev.x.b', 'run') })
    expect(m.actions.map((a) => `${a.plugin}/${a.action}:${a.label}`)).toEqual(['dev.x.a/run:Run again', 'dev.x.b/run:Go'])
  })

  it('a view is opened, changed and closed by its placement', () => {
    let m = fromSnapshot(snapshot())
    m = apply(m, { topic: 'view.changed', data: { view: view(7) } })
    m = apply(m, { topic: 'view.changed', data: { view: view(7, 'Review (2)') } })
    expect(m.views[7]?.title).toBe('Review (2)')
    const before = m
    m = apply(m, { topic: 'view.removed', data: { project: 'p1', placement: 7 } })
    expect(m.views[7]).toBeUndefined()
    expect(before.views[7]).toBeDefined()
  })

  it('an open file changes in place under its id, and goes when it closes', () => {
    let m = fromSnapshot(snapshot({ files: [file('a.rs', 1)] }))
    m = apply(m, { topic: 'files.pane', data: { file: file('b.rs', 2) } })
    expect(m.files).toEqual({ 3: file('b.rs', 2) })
    expect(apply(m, { topic: 'files.closed', data: { project: 'p1', file: 3 } }).files).toEqual({})
  })

  it('a message, a question, an effect or a notice leaves the model as it was', () => {
    const m = fromSnapshot(snapshot())
    expect(apply(m, { topic: 'view.message', data: { placement: 1, instance: 1, data: null } })).toBe(m)
    expect(apply(m, { topic: 'notice.show', data: { plugin: 'dev.x.a', text: 'hi', level: 'info' } })).toBe(m)
  })
})
