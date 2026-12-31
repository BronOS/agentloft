import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentsPage, type AgentRow, type AgentsActs } from './AgentsPage.tsx'

afterEach(cleanup)

const acts = (): AgentsActs => ({ check: vi.fn(), setOn: vi.fn(), approve: vi.fn(), startToSignIn: vi.fn(), install: vi.fn(), again: vi.fn(), showInstall: vi.fn(), showLog: vi.fn(), pluginPage: vi.fn(), discover: vi.fn() })
const row = (over: Partial<AgentRow> = {}): AgentRow => ({
  id: 'claude',
  label: 'Claude Code',
  mark: 'C',
  state: 'ready',
  on: true,
  version: '2.4.1',
  note: null,
  models: 3,
  plugin: { id: 'agentloft.claude', version: '1.0.0', bundled: true, by: null },
  ...over,
})
const card = (name: string) => screen.getByRole('article', { name })

describe('Settings › Agents', () => {
  it('one row per agent: its state, its plugin, Check again and On here', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row()]} acts={a} />)
    const c = card('Claude Code')
    expect(c.textContent).toContain('Ready')
    expect(c.textContent).toContain('2.4.1 · signed in · 3 models')
    expect(c.textContent).toContain('Claude Code plugin 1.0.0, bundled with agentloft')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(a.check).toHaveBeenCalledWith('claude')
    expect((screen.getByRole('switch', { name: 'Claude Code: on in harbor-api' }) as HTMLInputElement).checked).toBe(true)
  })

  it('turning it off asks first: the switch stays on until the person confirms', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row()]} acts={a} />)
    const sw = screen.getByRole('switch', { name: 'Claude Code: on in harbor-api' }) as HTMLInputElement
    fireEvent.click(sw)
    expect(a.setOn).toHaveBeenCalledWith('claude', false)
    expect(sw.checked).toBe(true)
  })

  it('not installed: says what is missing and offers Check again', () => {
    render(<AgentsPage project="harbor-api" agents={[row({ state: 'notInstalled', note: 'claude: not found on your PATH' })]} acts={acts()} />)
    const c = card('Claude Code')
    expect(c.textContent).toContain('Not installed')
    expect(c.textContent).toContain('Claude Code is not installed on this computer')
    expect(c.textContent).toContain('claude: not found on your PATH')
  })

  it('not installed: the adapter’s own words show once, under its name, never again in the notice', () => {
    render(<AgentsPage project="harbor-api" agents={[row({ state: 'notInstalled', note: 'Install Claude Code: claude is not on the PATH.' })]} acts={acts()} />)
    const c = card('Claude Code')
    expect(c.textContent!.split('claude is not on the PATH').length - 1).toBe(1)
    expect(c.textContent).not.toContain('..')
    expect(c.querySelector('.al-notice')!.textContent).toContain('Install it the way Claude Code says, then Check again.')
  })

  it('not signed in: start it to sign in, in its own tab', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row({ state: 'notSignedIn' })]} acts={a} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start Claude Code to sign in' }))
    expect(a.startToSignIn).toHaveBeenCalledWith('claude')
    expect(card('Claude Code').textContent).toContain('agentloft keeps no key for it.')
  })

  it('off here: the way back is one button', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row({ on: false })]} acts={a} />)
    expect(card('Claude Code').textContent).toContain('Off in harbor-api')
    fireEvent.click(screen.getByRole('button', { name: 'Turn Claude Code on here' }))
    expect(a.setOn).toHaveBeenCalledWith('claude', true)
  })

  it('bundled and not approved yet: Review and approve, and no switch until then', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row({ state: 'notApproved', on: false })]} acts={a} />)
    expect(card('Claude Code').textContent).toContain('Not approved yet')
    expect(screen.queryByRole('switch')).toBeNull()
    // Nothing to check before it is approved: its plugin never runs until then.
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Review and approve…' }))
    expect(a.approve).toHaveBeenCalledWith('claude')
  })

  it('a failed check: its note and the log', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[row({ state: 'failed', note: 'detect timed out' })]} acts={a} />)
    expect(card('Claude Code').textContent).toContain('detect timed out')
    fireEvent.click(screen.getByRole('button', { name: 'Show log' }))
    expect(a.showLog).toHaveBeenCalledWith('claude')
  })

  it('a plugin from the index is named with its author', () => {
    render(<AgentsPage project="harbor-api" agents={[row({ id: 'kite', label: 'Kite', mark: 'K', plugin: { id: 'kite.agent', version: '0.3.0', bundled: false, by: 'Kite Labs' } })]} acts={acts()} />)
    expect(card('Kite').textContent).toContain('Kite plugin 0.3.0 by Kite Labs')
  })

  it('Get more agents leads to Plugins', () => {
    const a = acts()
    render(<AgentsPage project="harbor-api" agents={[]} acts={a} />)
    fireEvent.click(screen.getByRole('button', { name: 'Get more agents' }))
    expect(a.discover).toHaveBeenCalled()
  })
})

const missing = (install: NonNullable<AgentRow['install']>) => row({ state: 'notApproved', on: false, version: null, install })
describe('an agent agentloft can install', () => {
  it('is offered, not marked as a fault, with nothing to check', () => {
    const a = acts()
    render(<AgentsPage project="harbor" computer="studio" agents={[missing({ state: 'missing', after: null, why: '' })]} acts={a} />)
    expect(screen.getByText('Not on studio yet')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Install…' }))
    expect(a.install).toHaveBeenCalledWith('claude')
  })

  it('says how its install goes, and leads to its tab', () => {
    const a = acts()
    const r = render(<AgentsPage project="harbor" computer="studio" agents={[missing({ state: 'next', after: 'Codex', why: '' })]} acts={a} />)
    expect(screen.getByText('After Codex')).toBeTruthy()
    r.rerender(<AgentsPage project="harbor" computer="studio" agents={[missing({ state: 'failed', after: null, why: 'No curl.' })]} acts={a} />)
    expect(screen.getByText('No curl.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show the tab' }))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(a.showInstall).toHaveBeenCalledWith('claude')
    expect(a.again).toHaveBeenCalledWith('claude')
  })
})
