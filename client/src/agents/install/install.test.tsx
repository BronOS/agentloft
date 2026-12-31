import type { AgentInfo, AgentInstall, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../../test/app.tsx'
import { WinContext, type Win } from '../../context.ts'
import { asksBeforeClose, ownersAlone, tabStatus } from '../../main/tabs.ts'
import { noticeFor } from '../../terminal/TerminalView.tsx'
import { ARM_MS } from '../../ui/armed.tsx'
import { AgentEntryRow } from '../AgentEntryRow.tsx'
import { readiness } from '../readiness.ts'
import { InstallDialog } from './InstallDialog.tsx'
import { Question } from './Question.tsx'
import { noAgentYet, saidOf } from './state.ts'
import { Strips } from './Strips.tsx'
import { reason, signInSteps } from './words.ts'

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  globalThis.matchMedia ??= (() => ({ matches: false })) as never
})
beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const make = (id: string, label: string, by: string): AgentInfo => ({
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
  installer: { by, account: `You sign in with your ${by} account.`, command: `curl ${id} | sh`, program: id, to: `~/.local/bin/${id}` },
})
const claude = make('claude', 'Claude Code', 'Anthropic')
const codex = make('codex', 'Codex', 'OpenAI')
const at = (a: AgentInfo, installing: Partial<AgentInstall>): AgentInfo => ({ ...a, installing: { state: 'running', from: `${a.id}.example`, ...installing } })
const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }
const studio = { the: 'studio', The: 'studio', far: true }

/** In the app, on a computer named studio. */
async function mount(ui: React.ReactNode, agents: AgentInfo[], installed: unknown = { terminal: 7 }, tabs: TabInfo[] = []) {
  const [opened, showTab] = [vi.fn(), vi.fn()]
  const win = { project, panels: { phone: false }, actions: { opened, showTab, open: vi.fn() } } as unknown as Win
  const r = renderInApp(<WinContext.Provider value={win}>{ui}</WinContext.Provider>, {
    live: true,
    projects: [project, { ...project, id: 'p2', name: 'quay' }],
    tabs,
    settings: { newTabMenu: [] } as never,
    plugins: [{ id: 'agentloft.claude', on: ['p1'] }] as never,
    // Its plugin is not read here: what Install approves is in approval.test.tsx.
    answer: (m) => (m === 'plugin.stage' ? Promise.reject(new Error('not here')) : m === 'network.get' ? { settings: {}, computer: 'studio' } : m === 'agents.list' ? { agents } : m === 'agents.install' ? installed : undefined),
  })
  await act(async () => {})
  return { ...r, opened, showTab }
}
const asked = (r: { calls: { method: string; params: unknown }[] }) => r.calls.filter((c) => c.method === 'agents.install').map((c) => (c.params as { agents: string[] }).agents)

describe('a computer with no agent', () => {
  it('is asked about only while none is there or on its way', () => {
    expect(noAgentYet([claude, codex])).toBe(true)
    expect(noAgentYet([at(claude, { state: 'running' }), at(codex, { state: 'next' })])).toBe(false)
    expect(noAgentYet([{ ...claude, found: true }, codex])).toBe(false)
    expect(noAgentYet([claude, { ...codex, installer: undefined, state: 'ready' } as never])).toBe(false)
    // Not looked yet, no list yet, and agents of other plugins alone: nothing to ask.
    expect(noAgentYet([{ ...claude, found: undefined } as never])).toBe(false)
    expect(noAgentYet(null)).toBe(false)
    expect(noAgentYet([])).toBe(false)
  })

  it('shows the command of each picked one before Install, which arms first', async () => {
    vi.useFakeTimers()
    const r = await mount(<Question project={project} agents={[claude, codex]} onNotNow={() => {}} onLater={() => {}} />, [claude, codex])
    expect(screen.getByRole('heading', { name: 'Which agents do you want on studio?' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Install' }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByText('curl claude | sh')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Claude Code' }))
    expect(screen.getByText('curl claude | sh')).toBeTruthy()
    expect(screen.getByText('curl codex | sh')).toBeTruthy()
    await act(async () => {})
    const both = screen.getByRole('button', { name: 'Install both' })
    expect(both.hasAttribute('disabled')).toBe(true)
    act(() => void vi.advanceTimersByTime(ARM_MS))
    await act(async () => fireEvent.click(both))
    expect(asked(r)).toEqual([['claude', 'codex']])
    expect(r.opened).toHaveBeenCalledWith(7)
  })

  it('the dialog of one agent asks for that one, and stays when it is refused', async () => {
    vi.useFakeTimers()
    const closed = vi.fn()
    const r = await mount(<InstallDialog agent={codex} project={project} onClose={closed} />, [claude, codex])
    act(() => void vi.advanceTimersByTime(ARM_MS))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install Codex' })))
    expect(asked(r)).toEqual([['codex']])
    expect(closed).toHaveBeenCalled()
  })

  it('cannot be left between the press and what came of it', async () => {
    vi.useFakeTimers()
    const daemon: { answers?: (v: unknown) => void } = {}
    const closed = vi.fn()
    const r = await mount(<InstallDialog agent={codex} project={project} onClose={closed} />, [claude, codex], new Promise((res) => (daemon.answers = res)))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel.hasAttribute('disabled')).toBe(false)
    act(() => void vi.advanceTimersByTime(ARM_MS))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install Codex' })))
    expect(asked(r)).toEqual([['codex']])
    expect(cancel.hasAttribute('disabled'), 'it goes on: Cancel would only hide it').toBe(true)
    expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(true)
    expect(closed).not.toHaveBeenCalled()
    await act(async () => daemon.answers!({ terminal: 7 }))
    expect(closed).toHaveBeenCalled()
  })

  it('that another window installs already, in another project, shows there', async () => {
    vi.useFakeTimers()
    const r = await mount(<InstallDialog agent={codex} project={project} onClose={() => {}} />, [claude, codex], { terminal: 9 }, [tab(9, 'Install Codex', { project: 'p2', install: 'codex' })])
    act(() => void vi.advanceTimersByTime(ARM_MS))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install Codex' })))
    expect(r.showTab).toHaveBeenCalledWith('p2', 9)
    expect(r.opened).not.toHaveBeenCalled()
  })
})

const words = (a: AgentInfo, on = true) => (({ held, way }) => [held, way])(readiness(a, on))
describe('an agent row', () => {
  it('offers to install a missing one, approved or not, and follows its install', () => {
    expect(words(claude)).toEqual(['Install…', 'install'])
    expect(words({ ...claude, state: 'notInstalled' }, false)).toEqual(['Install…', 'install'])
    expect(words(at(claude, { state: 'next' }))).toEqual(['installs next', 'waits'])
    expect(words(at(claude, { state: 'running' }))).toEqual(['installing…', 'tab'])
    expect(words(at(claude, { state: 'failed' }))).toEqual(['not installed', 'tab'])
    expect(words({ ...claude, found: true })).toEqual([null, 'approve'])
    // One agentloft has no installer for: as before.
    expect(words({ ...claude, installer: undefined, state: 'notInstalled' } as never)).toEqual(['not installed', 'settings'])
  })
  it('says what it does to one who cannot see it', () => {
    render(<AgentEntryRow glyph="C" label="Claude Code" hint="" keyText={null} ready={readiness(claude, true)} onSelect={() => {}} />)
    expect(screen.getByRole('menuitem', { name: 'Claude Code, not installed. Install…' })).toBeTruthy()
  })
})

describe('above the tab', () => {
  const t = tab(7, 'Install Claude Code', { kind: 'command', argv: ['sh'], install: 'claude' })
  const strips = async (a: AgentInfo, others: AgentInfo[] = [], over = t) => {
    const all = [a, ...others]
    const said = saidOf(over, all)
    if (!said) throw new Error('nothing said')
    return mount(<Strips tab={over} said={said} />, all)
  }

  it('says that it runs, and who is next', async () => {
    await strips(at(claude, { terminal: 7 }), [at(codex, { state: 'next' })])
    expect(screen.getByText('Installing Claude Code on studio')).toBeTruthy()
    expect(screen.getByText(/Codex is next, in a tab of its own\./)).toBeTruthy()
    expect(screen.queryByText(/ten minutes/)).toBeNull()
  })

  it('says when it takes long, and what stops it', async () => {
    await strips(at(claude, { terminal: 7, slow: true }), [])
    expect(screen.getByText(/still runs, for more than ten minutes now\. A slow connection can take that long\. Closing this tab stops it\./)).toBeTruthy()
  })

  it('a failure says why, with the way out and the other one instead', async () => {
    const r = await strips(at(claude, { terminal: 7, state: 'failed', trouble: 'noCurl', help: 'sudo apt install curl' }), [at(codex, { state: 'next' })])
    expect(screen.getByText('Claude Code was not installed')).toBeTruthy()
    expect(screen.getByText('sudo apt install curl')).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install Codex instead' })))
    expect(asked(r)).toEqual([['claude'], ['codex']])
  })

  it('one that is found while its plugin is off waits for the person', async () => {
    await strips(at({ ...codex, found: true }, { terminal: 7, state: 'installed' }), [], { ...t, install: 'codex' })
    expect(screen.getByRole('button', { name: 'Start Codex' })).toBeTruthy()
  })

  it('the sign-in steps go once it is signed in, and the advice comes, until it is hidden', async () => {
    const on = { agent: 'codex', label: 'Codex', mark: 'X', status: 'waiting', adapter: 'agentloft.codex' } as never
    const signing = tab(8, 'Codex', { agent: on, signIn: true })
    const signedOut = { ...codex, found: true, state: 'notSignedIn' as const }
    const ready = { ...signedOut, state: 'ready' as const, advice: { package: 'bubblewrap', command: 'sudo apt install bubblewrap' }, pathLine: 'x' }
    expect(saidOf(signing, [signedOut])).toMatchObject({ signIn: true, advice: false })
    expect(saidOf(tab(8, 'Codex', { agent: on }), [signedOut])).toBeNull()
    // The line for the PATH only where this window saw the install.
    expect(saidOf(signing, [ready])).toMatchObject({ signIn: false, advice: true, path: false })
    expect(saidOf({ ...signing, terminal: 7 }, [ready])).toMatchObject({ path: true })
    await strips(signedOut, [], signing)
    expect(screen.getByText('Sign in to Codex, on its own screen below')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Hide: Sign in/ }))
    expect(screen.queryByText('Sign in to Codex, on its own screen below')).toBeNull()
    cleanup()
    // Hidden for good, and at once.
    await strips(ready, [], signing)
    fireEvent.click(screen.getByRole('button', { name: /^Hide: Advice/ }))
    expect(screen.queryByText(/^Advice: install bubblewrap/)).toBeNull()
    expect(saidOf(signing, [ready])).toBeNull()
  })
})

describe('an installer’s tab', () => {
  const t = tab(7, 'Install Codex', { kind: 'command', argv: ['sh'], install: 'codex' })
  it('is busy, asks before it closes, and is the owner’s alone', () => {
    expect(tabStatus(t)).toEqual({ st: 'busy', label: 'installing' })
    expect(asksBeforeClose(t, null, null)).toBe(true)
    expect([t, tab(1, 'x', { signIn: true }), tab(2, 'y')].map(ownersAlone)).toEqual([true, true, false])
  })
  it('has no Run again: its own words say what to do', () => {
    const over = { ...t, state: { kind: 'exited', code: 0, closed: false } } as never
    const input = { tab: over, owner: true, size: null, connection: 1, typed: false, trouble: null, refused: null, cut: null, dismissCut: () => {}, folder: null, hostName: '', run: () => {}, fresh: () => {}, close: () => {}, fit: () => {} }
    expect(noticeFor(input)).toBeNull()
  })
})

const say = (agent: string, far: boolean, phone = false) => signInSteps(agent, far, phone, (w) => w).flat().join('')
describe('the words', () => {
  it('every trouble names what to do', () => {
    for (const trouble of ['unreachable', 'declined', 'noCurl', 'diskFull', 'noMemory', 'notFound', 'broken', 'other'] as const) expect(reason(at(claude, { state: 'failed', trouble }), studio)).toMatch(/\.$/)
    expect(reason(at(claude, { state: 'failed', trouble: 'unreachable' }), studio)).toBe('studio could not reach claude.example. Check that studio has internet access, then try again.')
  })
  it('the sign-in steps fit where the person sits', () => {
    expect(say('codex', true)).toContain('Sign in with Device Code')
    expect(say('codex', false)).not.toContain('Device Code')
    expect(say('claude', true)).toContain('in the browser of your own computer')
    expect(say('claude', true, true)).toContain('in the browser of this phone')
    expect(say('claude', false)).toContain('Your browser opens')
  })
})
