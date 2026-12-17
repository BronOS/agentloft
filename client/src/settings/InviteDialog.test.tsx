import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bridge } from '@agentloft/sdk/bridge.ts'
import { renderInApp, tab } from '../../test/app.tsx'
import { InviteDialog } from './InviteDialog.tsx'

// The desktop app's bridge, when a test sets one: null is a browser.
const app = vi.hoisted(() => ({ bridge: null as Partial<Bridge> | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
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
const made = { invite: 'i1', link: 'http://localhost:7433/join#secret-secret-secret', expiresAt: '2026-12-15T21:00:00Z' }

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

  it('warns that the link works on this Mac only, and that scrollback is shared', () => {
    open()
    expect(screen.getByText(/the link works in a browser on this computer/)).toBeTruthy()
    expect(screen.getByText(/their scrollback included/)).toBeTruthy()
  })

  it('Revoke revokes the link just made', async () => {
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Revoke' })))
    expect(calls.at(-1)).toEqual({ method: 'access.revokeInvite', params: { invite: 'i1' } })
  })

  it('says that terminals in a panel or an overlay are never shared', () => {
    open()
    expect(screen.getByText('Terminals in a panel or an overlay are never shared.')).toBeTruthy()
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

  it('a failed confirmation is a no', async () => {
    app.bridge = { platform: 'mac', confirmWiden: async () => Promise.reject(new Error('refused')) }
    const { calls } = open()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create link' })))
    expect(calls).toEqual([])
  })
})
