// What Install approves (ADR 0082): the stage whose words are on the page, of agentloft's own plugin for the picked agent, and
// nothing that only says it is.

import type { AgentInfo, Staged } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { ARM_MS } from '../../ui/armed.tsx'
import { Toasts } from '../../ui/toast.tsx'
import type { Confirm } from '../../settings/plugins/Approve.tsx'
import { Question } from './Question.tsx'
import { isItsOwn, useApproval } from './useApproval.tsx'

beforeAll(() => {
  globalThis.matchMedia ??= (() => ({ matches: false })) as never
})
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const make = (id: string, label: string): AgentInfo => ({
  id,
  plugin: `agentloft.${id}`,
  label,
  mark: label[0]!,
  state: 'notApproved',
  refuses: [],
  isolated: true,
  replies: true,
  models: [],
  efforts: [],
  found: false,
  installer: { by: 'its maker', account: '', command: `curl ${id} | sh`, program: id, to: `~/.local/bin/${id}` },
})
const claude = make('claude', 'Claude Code')
const codex = make('codex', 'Codex')
const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }
const other = { ...project, id: 'p2', name: 'lantern' }

const staged = (plugin: string, over: object = {}): Staged =>
  ({
    stage: `stage-${plugin}`,
    plugin: { id: plugin, name: plugin, version: '1.0.0' },
    source: { kind: 'bundled', path: `/app/plugins/${plugin}` },
    manifestHash: `hash-${plugin}`,
    permissions: [{ key: 'run', tone: 'run', text: ['Starts ', { code: plugin }, ' as you'], new: false }],
    downgrade: false,
    guestAware: false,
    ...over,
  }) as unknown as Staged

/** Shown to a person, whose window gets `answer` for a plugin's stage. */
async function mount(ui: React.ReactNode, answer: (plugin: string) => Staged = staged, approve: () => unknown = () => ({ plugin: {} })) {
  const r = renderInApp(
    <>
      {ui}
      <Toasts />
    </>,
    {
      live: true,
      projects: [project, other],
      answer: (m, p) => {
        if (m === 'network.get') return { settings: {}, computer: 'studio' }
        if (m === 'agents.list') return { agents: [claude, codex] }
        if (m === 'plugin.stage') return answer((p as { source: { id: string } }).source.id)
        if (m === 'plugin.approve') return approve()
        return undefined
      },
    },
  )
  await act(async () => {})
  const of = (method: string) => r.calls.filter((c) => c.method === method).map((c) => c.params as Record<string, unknown>)
  return { ...r, of }
}
const ask = <Question project={project} agents={[claude, codex]} onNotNow={() => {}} onLater={() => {}} />
async function press(name: string) {
  act(() => void vi.advanceTimersByTime(ARM_MS))
  await act(async () => fireEvent.click(screen.getByRole('button', { name })))
}
const button = () => screen.getByRole('button', { name: 'Install Codex' })
const pick = (name: string) => act(async () => fireEvent.click(screen.getByRole('checkbox', { name })))

describe('Install also approves', () => {
  it('the words stand there first; then exactly those stages, and only then the installs', async () => {
    const r = await mount(ask)
    expect(r.of('plugin.stage')).toEqual([])
    await pick('Claude Code')
    await pick('Codex')
    expect(screen.getByText('Install also approves agentloft’s plugin for Claude Code and Codex')).toBeTruthy()
    expect(screen.getByText('agentloft.codex').closest('li')?.textContent).toContain('Starts agentloft.codex as you')
    expect(r.of('plugin.approve')).toEqual([])
    await press('Install both')
    expect(r.of('plugin.approve')).toEqual([
      { stage: 'stage-agentloft.claude', enableIn: 'p1' },
      { stage: 'stage-agentloft.codex', enableIn: 'p1' },
    ])
    expect(r.of('plugin.enable')).toEqual(['claude', 'codex'].map((a) => ({ plugin: `agentloft.${a}`, project: 'p2', on: true })))
    expect(r.of('agents.install').map((p) => p['agents'])).toEqual([['claude', 'codex']])
  })

  it('waits for the words, and again when they change', async () => {
    const waiting: ((s: Staged) => void)[] = []
    await mount(ask, () => new Promise<Staged>((res) => void waiting.push(res)) as never)
    await pick('Codex')
    act(() => void vi.advanceTimersByTime(ARM_MS))
    expect(button().hasAttribute('disabled'), 'nothing to read yet').toBe(true)
    await act(async () => waiting[0]!(staged('agentloft.codex')))
    expect(button().hasAttribute('disabled'), 'just drawn').toBe(true)
    act(() => void vi.advanceTimersByTime(ARM_MS))
    expect(button().hasAttribute('disabled')).toBe(false)
  })

  it.each([
    ['another plugin', { plugin: { id: 'bronos.codex', name: 'Codex', version: '1.0.0' } }],
    ['a linked folder', { source: { kind: 'linked', path: '/tmp/x' } }],
    ['one from a repository', { source: { kind: 'git', url: 'https://x', tag: 'v1', commit: 'c' } }],
    ['another version than the one there', { installed: { version: '0.9.0' } }],
    ['kept data to decide about', { oldData: { source: { kind: 'linked', path: '/tmp/x' } } }],
  ])('never approves %s: it is let go, and asked about once the program is there', async (_, over) => {
    expect(isItsOwn(codex, staged('agentloft.codex', over))).toBe(false)
    const r = await mount(ask, (id) => staged(id, over))
    await pick('Codex')
    expect(r.of('plugin.discard')).toEqual([{ stage: 'stage-agentloft.codex' }])
    expect(screen.queryByText(/Install also approves/)).toBeNull()
    await press('Install Codex')
    expect(r.of('plugin.approve')).toEqual([])
    expect(r.of('agents.install')).toHaveLength(1)
  })

  it('one that is not approved is not installed, and the person hears why', async () => {
    const r = await mount(ask, staged, () => {
      throw new Error('the stage is gone')
    })
    await pick('Codex')
    await press('Install Codex')
    expect(r.of('agents.install')).toEqual([])
    expect(screen.getByText(/Codex was not installed: agentloft’s plugin for it was not approved/)).toBeTruthy()
  })
})

/** The hook with the desktop app's dialog, which `confirm` plays. */
function InTheApp({ confirm, done }: { confirm: Confirm; done: (ids: string[]) => void }) {
  const both = [claude, codex]
  const approval = useApproval(project, both, confirm)
  return (
    <button type="button" disabled={!approval.ready} onClick={() => void approval.approve(both).then((yes) => done(yes.map((a) => a.id)))}>
      go
    </button>
  )
}

describe('in the desktop app', () => {
  it('its dialog asks about each stage; a no installs nothing for that agent and says so', async () => {
    const second: (() => void)[] = []
    const confirm = vi.fn((what: { stage: string }) => (what.stage.endsWith('claude') ? Promise.resolve(null) : new Promise((res) => void second.push(() => res('yes-codex')))))
    const done = vi.fn()
    const r = await mount(<InTheApp confirm={confirm as never} done={done} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })))
    const no = 'Claude Code was not installed: you did not allow agentloft’s plugin for it.'
    expect(screen.queryByText(no), 'not under the next dialog, where it would go unread').toBeNull()
    await act(async () => second[0]!())
    expect(confirm.mock.calls.map(([w]) => w)).toEqual(
      ['claude', 'codex'].map((a) => ({ kind: 'install', stage: `stage-agentloft.${a}`, manifestHash: `hash-agentloft.${a}`, enableIn: 'p1' })),
    )
    expect(r.of('plugin.approve')).toEqual([{ stage: 'stage-agentloft.codex', enableIn: 'p1', approval: 'yes-codex' }])
    expect(done).toHaveBeenCalledWith(['codex'])
    expect(screen.getByText(no).closest('[data-tone="error"]'), 'not with the mark of what went well').toBeTruthy()
  })
})
