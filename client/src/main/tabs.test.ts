import { describe, expect, it } from 'vitest'
import type { TerminalLayout as Layout } from '@agentloft/sdk/layout.ts'
import { programName, successorOf } from './tabs.ts'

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
const layoutOf = (...main: Layout['main']): Layout => ({ main, left: [], right: [], bottom: [], overlays: [] })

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
