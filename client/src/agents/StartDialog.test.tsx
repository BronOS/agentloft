import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { StartDialog } from './StartDialog.tsx'

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const claude: AgentInfo = {
  id: 'claude',
  plugin: 'agentloft.claude',
  label: 'Claude Code',
  mark: 'C',
  state: 'ready',
  refuses: [],
  isolated: true,
  replies: true,
  efforts: [
    { id: 'default', label: 'Default' },
    { id: 'high', label: 'High' },
  ],
  models: [
    { id: 'default', label: 'Default', efforts: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }] },
    { id: 'opus', label: 'Opus 5.5', efforts: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }] },
  ],
}
const codex: AgentInfo = { ...claude, id: 'codex', plugin: 'agentloft.codex', label: 'Codex', mark: 'X', state: 'notInstalled', models: [], efforts: [] }
const kite: AgentInfo = { ...claude, id: 'kite', plugin: 'dev.kite', label: 'Kite', mark: 'K', state: 'ready', efforts: [], models: [{ id: 'default', label: 'Default', efforts: [] }] }
const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }
const settings = { newTabMenu: [{ id: 'shell', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' }] } as never

function mount(agents: AgentInfo[], plugins = [{ id: 'agentloft.claude', on: ['p1'] }, { id: 'agentloft.codex', on: ['p1'] }, { id: 'dev.kite', on: [] }]) {
  const start = vi.fn()
  const closed = vi.fn()
  const r = renderInApp(<StartDialog project={project} onStart={start} onClose={closed} />, {
    live: true,
    settings,
    plugins: plugins as never,
    answer: (m) => (m === 'agents.list' ? { agents } : undefined),
  })
  return { ...r, start, closed }
}
const flush = () => act(async () => {})

describe('Agent and model…', () => {
  it('starts the agent with the model and effort picked; Default passes nothing', async () => {
    const r = mount([claude, codex])
    await flush()
    expect(screen.getByRole('heading', { name: 'Start an agent' })).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'opus' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    expect(r.start).toHaveBeenCalledWith({ kind: 'agent', agent: 'claude', model: 'opus' }, expect.objectContaining({ id: 'claude' }))
    expect(r.calls.some((c) => c.method === 'settings.set')).toBe(false)
  })

  it('“Also add it to the New tab menu” adds the entry too', async () => {
    const r = mount([claude])
    await flush()
    fireEvent.change(screen.getByRole('combobox', { name: 'Effort' }), { target: { value: 'high' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Also add it to the New tab menu' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    const set = r.calls.find((c) => c.method === 'settings.set')!.params as { key: string; value: { label: string; launch: unknown }[] }
    expect(set.key).toBe('newTabMenu')
    expect(set.value.at(-1)).toMatchObject({ label: 'Claude Code', launch: { kind: 'agent', agent: 'claude', effort: 'high' }, scope: 'all', place: 'tab' })
  })

  it('an agent not installed says so with the way out, and cannot start', async () => {
    mount([codex, claude])
    await flush()
    const pick = screen.getByRole('combobox', { name: 'Agent' }) as HTMLSelectElement
    expect([...pick.options].map((o) => o.textContent)).toEqual(['Codex (not installed)', 'Claude Code'])
    expect(document.body.textContent).toContain('Codex is not installed on this computer')
    expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).disabled).toBe(true)
  })

  it('an agent off here offers to turn it on', async () => {
    const r = mount([kite])
    await flush()
    expect(document.body.textContent).toContain('The Kite plugin is off in harbor')
    fireEvent.click(screen.getByRole('button', { name: 'Turn Kite on here' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.enable', params: { plugin: 'dev.kite', project: 'p1', on: true } })
  })

  it('an agent with no effort setting says so, and its effort cannot be picked', async () => {
    mount([kite], [{ id: 'dev.kite', on: ['p1'] }])
    await flush()
    expect((screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement).disabled).toBe(true)
    expect(document.body.textContent).toContain('Kite has no effort setting.')
  })

  it('a bundled agent not approved yet says Start asks first', async () => {
    mount([{ ...claude, state: 'notApproved' }], [])
    await flush()
    expect(screen.getByRole('button', { name: 'Start (asks first)…' })).toBeTruthy()
  })
})
