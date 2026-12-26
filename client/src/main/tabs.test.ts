import { describe, expect, it } from 'vitest'
import type { Layout, TabAgent, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { tab } from '../../test/app.tsx'
import { itemName, needsYou, programName, rowItem, successorOf, tabStatus } from './tabs.ts'

describe('programName', () => {
  it('is the last part of the program path, without the arguments', () => {
    expect(programName(['/usr/bin/git', 'log', '-p'])).toBe('git')
    expect(programName(['git', 'log'])).toBe('git')
    expect(programName(['./scripts/run.sh', '--token', 'x'])).toBe('run.sh')
    expect(programName(['/opt/tool/'])).toBe('tool')
  })
  it('falls back to "command" when there is no program', () => {
    expect(programName([])).toBe('command')
    expect(programName(['/'])).toBe('command')
  })
})

const pane = (terminal: number) => ({ kind: 'pane' as const, terminal })
const layoutOf = (...main: Layout['main']): Layout => ({ main, left: [], right: [], bottom: [], overlays: [], slots: [] })

describe('successorOf', () => {
  const l = layoutOf(pane(1), { kind: 'group', id: 'g', members: [pane(2), pane(3), pane(4)] }, pane(5))
  it('in a group: the next member, else the previous', () => {
    expect(successorOf(l, 3, {})).toBe(4)
    expect(successorOf(l, 4, {})).toBe(3)
  })
  it('a plain tab: the next tab, else the previous; what that tab shows', () => {
    expect(successorOf(l, 1, { g: 't3' })).toBe(3)
    expect(successorOf(l, 5, {})).toBe(2)
    expect(successorOf(layoutOf(pane(1)), 1, {})).toBeNull()
  })
  it('in a split: another pane of it', () => {
    const s = layoutOf({ kind: 'split', id: 's', axis: 'row', children: [pane(1), pane(2)] }, pane(3))
    expect(successorOf(s, 1, {})).toBe(2)
    expect(successorOf(s, 2, {})).toBe(1)
  })
})

describe('a plugin view’s tab', () => {
  const v = { placement: 6, plugin: 'dev.x.review', pluginName: 'Reviewer', view: 'review', place: 'tab', title: 'Review', backend: 'up', dirty: false, hosts: ['tab'] } as ViewInfo
  const views = new Map([[6, v]])
  it('is named by its title, else its plugin, and is one tab', () => {
    expect(itemName({ kind: 'view', placement: 6 }, new Map(), views, new Map(), new Map(), new Map())).toBe('Review')
    expect(itemName({ kind: 'view', placement: 6 }, new Map(), new Map([[6, { ...v, title: '' }]]), new Map(), new Map(), new Map())).toBe('Reviewer')
    expect(itemName({ kind: 'view', placement: 9 }, new Map(), views, new Map(), new Map(), new Map())).toBe('View 9')
    expect(rowItem({ kind: 'view', placement: 6 }, { tabs: new Map(), views, pages: new Map(), rooms: new Map(), files: new Map(), view: { selected: null, shown: {}, focused: null } })).toEqual({ key: 'v6', kind: 'view', text: 'Review', count: 1, needs: [] })
  })

  it('a terminal closed beside a view in a split gives way to the view', () => {
    const l: Layout = { main: [{ kind: 'split', id: 's', axis: 'row', children: [{ kind: 'pane', terminal: 1 }, { kind: 'view', placement: 6 }] }], left: [], right: [], bottom: [], overlays: [], slots: [] }
    expect(successorOf(l, 1, {})).toEqual({ view: 6 })
  })
})

const agent = (over: Partial<TabAgent> = {}): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status: 'busy', isolated: false, queued: 0, freshOffer: false, ...over })

describe('a tab’s status', () => {
  it('a shell that runs shows none', () => {
    expect(tabStatus(tab(1, 'zsh'))).toBeNull()
  })

  it('an agent shows what its agent is doing, in the window’s words', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'busy' }) }))).toEqual({ st: 'busy', label: 'working' })
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'needsYou' }) }))).toEqual({ st: 'needs-you', label: 'needs you' })
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'thinking' as never }) }))).toEqual({ st: 'unknown', label: 'unknown' })
  })

  it('an agent that is resuming says so', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', state: { kind: 'resuming' }, agent: agent({ status: 'starting', why: 'resuming' }) }))).toEqual({ st: 'starting', label: 'resuming' })
  })

  it('an ended terminal says how it ended, agent or not', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', state: { kind: 'exited', code: 1, closed: false }, agent: agent({ status: 'exited' }) }))).toEqual({ st: 'exited', label: 'exited with code 1' })
  })

  it('needs you is the agent’s own status, nothing else', () => {
    expect(needsYou(tab(1, 'zsh'))).toBe(false)
    expect(needsYou(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'needsYou' }) }))).toBe(true)
    expect(needsYou(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'waiting' }) }))).toBe(false)
  })
})

describe('an open file’s tab', () => {
  it('is named by its file; the next tab takes its place', () => {
    const files = new Map([[5, { id: 5, project: 'p1', path: 'src/a.ts', opener: { kind: 'card' as const }, preview: false, generation: 1 }]])
    expect(itemName({ kind: 'file', file: 5 }, new Map(), new Map(), new Map(), new Map(), files)).toBe('a.ts')
    const l = layoutOf(pane(1), { kind: 'file', file: 5 }, { kind: 'file', file: 6 })
    expect(successorOf(l, { file: 5 }, {})).toEqual({ file: 6 })
    expect(successorOf(l, { file: 6 }, {})).toEqual({ file: 5 })
  })
})
