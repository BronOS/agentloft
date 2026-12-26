import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ApproveDialog } from './Approve.tsx'
import { fakeApi, PERMS, staged } from './fixtures.ts'
import type { Staged } from './shapes.ts'
import { renderInApp } from '../../../test/app.tsx'

afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const project = { id: 'p1', name: 'harbor' }
const projects = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }]

function open(s: Staged, confirm: ((w: unknown) => Promise<string | null>) | null = null) {
  const done: unknown[] = []
  let closed = 0
  const f = fakeApi()
  render(<ApproveDialog staged={s} project={project} projects={projects} api={f.api} confirm={confirm} onDone={(p) => void done.push(p)} onClose={() => void closed++} />)
  return { ...f, done, closed: () => closed }
}

/** Past the arming second. */
function arm() {
  act(() => void vi.advanceTimersByTime(1000))
}

describe('approving a staged plugin', () => {
  it('draws the daemon’s words and installs only after the button arms', async () => {
    vi.useFakeTimers()
    try {
      const o = open(staged())
      expect(screen.getByRole('heading', { name: 'Install Reviewer?' })).toBeTruthy()
      expect(screen.getAllByRole('listitem')).toHaveLength(PERMS.length)
      const ok = screen.getByRole('button', { name: 'Install and turn on' }) as HTMLButtonElement
      fireEvent.click(ok)
      expect(o.calls).toEqual([])
      arm()
      await act(async () => fireEvent.click(ok))
      expect(o.calls).toEqual([['approve', { stage: 'st1', enableIn: 'p1' }]])
      expect(o.done).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('enable_all_wording: “On in all current projects” turns it on in each project there is now', async () => {
    vi.useFakeTimers()
    try {
      const o = open(staged())
      fireEvent.click(screen.getByRole('radio', { name: 'On in all current projects' }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(o.calls).toEqual([
        ['approve', { stage: 'st1', enableIn: 'p1' }],
        ['enable', 'reviewer', 'p2', true],
        ['enable', 'reviewer', 'p3', true],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('in the desktop app the system’s dialog asks after core’s; no approval, no install', async () => {
    vi.useFakeTimers()
    try {
      const asked: unknown[] = []
      const o = open(staged(), async (w) => (asked.push(w), null))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      // The system's dialog is asked about exactly what the install then sends: the project it turns on in, too.
      expect(asked).toEqual([{ kind: 'install', stage: 'st1', manifestHash: 'h1', enableIn: 'p1' }])
      expect(o.calls).toEqual([])
      cleanup()
      const p = open(staged(), async () => 'ap-1')
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(p.calls).toEqual([['approve', { stage: 'st1', enableIn: 'p1', approval: 'ap-1' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('says which files open with it, and a tick taken off goes to the system’s dialog and the install alike', async () => {
    vi.useFakeTimers()
    try {
      const asked: unknown[] = []
      const s = staged({ takes: ['Opens .sh files, instead of Shell', 'Opens .x files'] })
      const o = open(s, async (w) => (asked.push(w), 'ap-3'))
      const tick = screen.getByRole('checkbox', { name: 'Opens .sh files, instead of Shell Opens .x files' }) as HTMLInputElement
      expect(tick.checked).toBe(true)
      fireEvent.click(tick)
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(asked).toEqual([{ kind: 'install', stage: 'st1', manifestHash: 'h1', enableIn: 'p1', openTypes: false }])
      expect(o.calls).toEqual([['approve', { stage: 'st1', enableIn: 'p1', openTypes: false, approval: 'ap-3' }]])
      cleanup()
      const p = open(s)
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(p.calls).toEqual([['approve', { stage: 'st1', enableIn: 'p1' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a system confirmation that failed says so in the dialog, and installs nothing', async () => {
    vi.useFakeTimers()
    try {
      const o = open(staged(), async () => Promise.reject(new Error('agentloft could not read what this plugin asks for: no such stage')))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(screen.getByText(/could not read what this plugin asks for/)).toBeTruthy()
      expect(o.calls).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('kept data from another source is asked about in the system’s dialog with the answer the install sends', async () => {
    vi.useFakeTimers()
    try {
      const asked: unknown[] = []
      const o = open(staged({ oldData: { source: { kind: 'git', url: 'https://github.com/good/mail', tag: 'v1', commit: 'c1' } } }), async (w) => (asked.push(w), 'ap-2'))
      arm()
      fireEvent.click(screen.getByRole('radio', { name: /Keep it/ }))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Install and turn on' })))
      expect(asked).toEqual([{ kind: 'install', stage: 'st1', manifestHash: 'h1', oldData: 'keep', enableIn: 'p1' }])
      expect(o.calls).toEqual([['approve', { stage: 'st1', enableIn: 'p1', oldData: 'keep', approval: 'ap-2' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a downgrade and old data need their answers first', async () => {
    vi.useFakeTimers()
    try {
      // A downgrade is over a newer installed version; old data is from an earlier install.
      const o = open(staged({ downgrade: true, installed: { version: '0.9.0', source: { kind: 'linked', path: '~/x' } }, oldData: { source: { kind: 'linked', path: '~/x' } } }))
      arm()
      expect(screen.getByRole('heading', { name: 'Go back to Reviewer 0.8.0?' })).toBeTruthy()
      const ok = screen.getByRole('button', { name: 'Go back' }) as HTMLButtonElement
      expect(ok.disabled).toBe(true)
      fireEvent.click(screen.getByRole('checkbox', { name: /older version anyway/ }))
      expect(ok.disabled).toBe(true)
      fireEvent.click(screen.getByRole('radio', { name: /Keep it/ }))
      expect(ok.disabled).toBe(false)
      await act(async () => fireEvent.click(ok))
      expect(o.calls).toEqual([['approve', { stage: 'st1', downgrade: true, oldData: 'keep' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a bundled agent’s first start: its own words, and on in every project with no choice to make', async () => {
    vi.useFakeTimers()
    try {
      const done: unknown[] = []
      const f = fakeApi()
      const s = staged({ plugin: { id: 'agentloft.claude', name: 'Claude Code', version: '1.0.0' }, source: { kind: 'bundled', path: '/x' } })
      render(
        <ApproveDialog
          staged={s}
          project={project}
          projects={projects}
          api={f.api}
          confirm={null}
          firstStart="Claude Code"
          onDone={(p) => void done.push(p)}
          onClose={() => {}}
        />,
      )
      expect(screen.getByRole('heading', { name: 'Start Claude Code for the first time?' })).toBeTruthy()
      expect(screen.queryByRole('radio')).toBeNull()
      expect(document.body.textContent).toContain('You approve it once; then Claude Code is on in every project.')
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve and start Claude Code' })))
      expect(f.calls).toEqual([
        ['approve', { stage: 'st1', enableIn: 'p1' }],
        ['enable', 'reviewer', 'p2', true],
        ['enable', 'reviewer', 'p3', true],
      ])
      expect(done).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a bundled agent’s plugin is drawn with its agent’s mark, before it is approved too', async () => {
    const agent = { id: 'codex', plugin: 'agentloft.codex', label: 'Codex', mark: 'X', state: 'notApproved', refuses: [], isolated: true, replies: true, models: [], efforts: [] }
    const s = staged({ plugin: { id: 'agentloft.codex', name: 'Codex', version: '1.0.0' }, source: { kind: 'bundled', path: '/x' } })
    renderInApp(<ApproveDialog staged={s} project={project} projects={projects} api={fakeApi().api} confirm={null} firstStart="Codex" onDone={() => {}} onClose={() => {}} />, {
      settings: {} as never,
      live: true,
      answer: (m) => (m === 'agents.list' ? { agents: [agent] } : undefined),
    })
    await act(async () => {})
    expect(document.querySelector('dialog .detail-head .pl-am')?.textContent).toBe('X')
  })

  it('a first start from Settings, with no project open, still turns it on in every project', async () => {
    vi.useFakeTimers()
    try {
      const f = fakeApi()
      render(
        <ApproveDialog
          staged={staged()}
          project={null}
          projects={projects}
          api={f.api}
          confirm={null}
          firstStart="Claude Code"
          onDone={() => {}}
          onClose={() => {}}
        />,
      )
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve and start Claude Code' })))
      expect(f.calls).toEqual([
        ['approve', { stage: 'st1' }],
        ['enable', 'reviewer', 'p1', true],
        ['enable', 'reviewer', 'p2', true],
        ['enable', 'reviewer', 'p3', true],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('an update that asks for more shows what is new, and Not now discards the stage', () => {
    const o = open(
      staged({
        installed: { version: '0.7.0', source: { kind: 'linked', path: '~/x' } },
        kept: [PERMS[1]!],
      }),
    )
    expect(screen.getByRole('heading', { name: 'Update Reviewer to 0.8.0?' })).toBeTruthy()
    // Only the new line is in the main list; the kept one is under "Already allowed".
    expect(screen.getByText('Already allowed (1)')).toBeTruthy()
    expect(screen.queryByRole('radio', { name: 'On in all current projects' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(o.calls).toEqual([['discard', 'st1']])
    expect(o.closed()).toBe(1)
  })

  it('being shown to guests is said on its own line, not as something it asks to do', () => {
    open(staged({ guestAware: true }))
    const asks = screen.getByText('It asks to').closest('.al-field')!
    expect(asks.textContent).not.toMatch(/guest/i)
    expect(screen.getByText('Its views can be shown to guests you invite, in a project where you turn that on.')).toBeTruthy()
    cleanup()
    open(staged())
    expect(screen.queryByText(/shown to guests/)).toBeNull()
  })

  it('a linked folder says it runs that folder’s code as you', () => {
    open(staged({ source: { kind: 'linked', path: '~/code/aloft-todo' } }))
    expect(screen.getByRole('heading', { name: 'Add Reviewer from a folder?' })).toBeTruthy()
    expect(screen.getByText('It runs code from this folder as you')).toBeTruthy()
  })
})
