import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bridge } from '@agentloft/sdk/bridge.ts'
import { renderInApp, tab } from '../../test/app.tsx'
import { InviteDialog } from './InviteDialog.tsx'

// The desktop app's bridge, when a test sets one: null is a browser.
const app = vi.hoisted(() => ({ bridge: null as Partial<Bridge> | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  appWindow: null,
  remoteWindow: null,
  get bridge() {
    return app.bridge
  },
}))

afterEach(() => {
  cleanup()
  app.bridge = null
})

const project = { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: '/tmp/harbor' } as const
const tabs = [tab(1, 'zsh'), tab(2, 'pnpm dev', { kind: 'command', argv: ['pnpm', 'dev'] }), tab(3, 'logs')]
/** A tab's checkbox, by its title tN. */
const box = (n: number) => screen.getByRole('checkbox', { name: new RegExp(`t${n}$`) }) as HTMLInputElement
const made = { invite: 'i1', link: 'http://localhost:7433/join#secret-secret-secret', expiresAt: '2026-12-15T21:00:00Z' }

const show = (some: ReturnType<typeof tab>[]) => renderInApp(<InviteDialog project={project} tabs={some} open onClose={() => {}} />, { tabs: some })

function open() {
  return renderInApp(<InviteDialog project={project} tabs={tabs} open onClose={() => {}} />, {
    tabs,
    answer: (m) => (m === 'access.invite' ? made : {}),
  })
}

describe('InviteDialog', () => {
  it('default is all tabs, and new ones, for "Guest", expiring in an hour', async () => {
    const { calls } = open()
    expect((screen.getByLabelText('For') as HTMLInputElement).value).toBe('Guest')
    expect((screen.getByLabelText('All tabs, and new ones') as HTMLInputElement).checked).toBe(true)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(calls).toEqual([
      { method: 'access.invite', params: { project: 'p1', name: 'Guest', scope: 'all', tabs: [], expires: 'hour' } },
    ])
    expect((screen.getByLabelText('Invite link') as HTMLInputElement).value).toBe(made.link)
  })

  it('only these tabs sends the checked ids, and needs at least one', async () => {
    const { calls } = open()
    fireEvent.change(screen.getByLabelText('For'), { target: { value: 'Sam' } })
    fireEvent.click(screen.getByLabelText('Only these tabs'))
    const create = screen.getByRole('button', { name: 'Create link' }) as HTMLButtonElement
    expect(create.disabled).toBe(true)
    fireEvent.click(screen.getByLabelText(/pnpm dev/))
    fireEvent.click(screen.getByLabelText(/logs/))
    fireEvent.change(screen.getByLabelText('Link expires'), { target: { value: 'week' } })
    await act(async () => fireEvent.click(create))
    expect(calls[0]).toEqual({
      method: 'access.invite',
      params: { project: 'p1', name: 'Sam', scope: 'only', tabs: [2, 3], expires: 'week' },
    })
  })

  it('has no “Watch and type” control: guests only watch', () => {
    open()
    expect(screen.queryByText(/watch and type/i)).toBeNull()
    expect(screen.queryByRole('radio', { name: /type/i })).toBeNull()
    expect(screen.getByText('Watch: they see the terminals, and cannot type in them.')).toBeTruthy()
  })

  it('says that scrollback is shared; a localhost link says where it works', async () => {
    open()
    expect(screen.getByText(/their scrollback included/)).toBeTruthy()
    expect(screen.queryByText(/This link works on/)).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(screen.getByText(/This link works on .* only/)).toBeTruthy()
  })

  it('Revoke revokes the link just made', async () => {
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Revoke' })))
    expect(calls.at(-1)).toEqual({ method: 'access.revokeInvite', params: { invite: 'i1' } })
  })

  it('says what is never shared', () => {
    open()
    expect(
      screen.getByText(/Terminals in a panel or an overlay, and files opened in a terminal program, are never shared\./),
    ).toBeTruthy()
  })

  it('does not offer a file opened in a terminal program', () => {
    const some = [tab(1, 'zsh'), tab(2, 'notes.md', { kind: 'command', file: { path: 'notes.md' } })]
    show(some)
    fireEvent.click(screen.getByLabelText('Only these tabs'))
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    expect(screen.queryByText('notes.md')).toBeNull()
  })

  it('names the agents no guest is shown, and what shares them', () => {
    const one = show([tab(1, 'zsh'), tab(2, 'Claude Code', { signIn: true })])
    expect(screen.getByText('“Claude Code” is not shown to guests: its screen may hold a sign-in. Run it again to share it.')).toBeTruthy()
    one.unmount()
    const two = show([tab(1, 'Codex', { signIn: true }), tab(2, 'Claude Code', { signIn: true })])
    expect(screen.getByText(/^“Codex” and “Claude Code” are not shown to guests: .* Run them again to share them\.$/)).toBeTruthy()
    two.unmount()
    show([tab(1, 'zsh')])
    expect(screen.queryByText(/not shown to guests/)).toBeNull()
  })
})

describe('InviteDialog in the desktop app', () => {
  it('the dialog must be allowed: no approval, no invite', async () => {
    const asked: unknown[] = []
    app.bridge = { platform: 'linux', confirmWiden: async (what) => (asked.push(what), null) }
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(asked).toEqual([{ kind: 'invite', project: 'p1', scope: 'all', tabs: [], expires: 'hour' }])
    expect(calls, 'nothing is made without Allow').toEqual([])
    expect(screen.queryByLabelText('Invite link')).toBeNull()
    expect((screen.getByRole('button', { name: 'Create link' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an allowed invite carries its approval, for this project', async () => {
    app.bridge = { platform: 'mac', confirmWiden: async () => 'approval-1' }
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(calls).toEqual([
      { method: 'access.invite', params: { project: 'p1', name: 'Guest', scope: 'all', tabs: [], expires: 'hour', approval: 'approval-1' } },
    ])
  })

  it('names at most 8 tabs, says so before the click, and offers all tabs instead: never a refused approval', async () => {
    const asked: unknown[] = []
    app.bridge = { platform: 'linux', confirmWiden: async (what) => (asked.push(what), 'approval-1') }
    const many = Array.from({ length: 10 }, (_, i) => tab(i + 1, `t${i + 1}`))
    const { calls } = renderInApp(<InviteDialog project={project} tabs={many} open onClose={() => {}} />, {
      tabs: many,
      answer: (m) => (m === 'access.invite' ? made : {}),
    })
    fireEvent.click(screen.getByLabelText('Only these tabs'))
    for (let i = 1; i <= 8; i++) fireEvent.click(box(i))
    const ninth = box(9)
    expect(ninth.disabled, 'a ninth tab cannot be picked').toBe(true)
    expect(ninth.getAttribute('aria-describedby'), 'and it says why').toBeTruthy()
    expect(screen.getByText(/at most 8 tabs by name/)).toBeTruthy()
    fireEvent.click(ninth)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect((asked[0] as { tabs: number[] }).tabs).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    // More than that: all tabs, offered right there.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Done' })))
    fireEvent.click(screen.getByLabelText('Only these tabs'))
    for (let i = 1; i <= 8; i++) fireEvent.click(box(i))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Share all tabs instead' })))
    expect((screen.getByLabelText('All tabs, and new ones') as HTMLInputElement).checked).toBe(true)
    expect(calls.filter((c) => c.method === 'access.invite')).toHaveLength(1)
  })

  it('in a browser there is no confirmation, so no limit', () => {
    const many = Array.from({ length: 10 }, (_, i) => tab(i + 1, `t${i + 1}`))
    renderInApp(<InviteDialog project={project} tabs={many} open onClose={() => {}} />, { tabs: many })
    fireEvent.click(screen.getByLabelText('Only these tabs'))
    for (let i = 1; i <= 9; i++) fireEvent.click(box(i))
    expect((box(10)).disabled).toBe(false)
    expect(screen.queryByText(/at most 8 tabs by name/)).toBeNull()
  })

  it('a confirmation that failed makes nothing, and the dialog says why', async () => {
    app.bridge = { platform: 'mac', confirmWiden: async () => Promise.reject(new Error('agentloft could not read the project')) }
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(calls).toEqual([])
    expect(screen.getByText(/agentloft could not read the project/)).toBeTruthy()
  })
})
