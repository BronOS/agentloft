import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { Layout, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { whatGoes } from '../files/Trash.tsx'
import { askDialog, DialogHost, endCloseQuestion, endTrashQuestion } from './DialogHost.tsx'

afterEach(() => {
  act(() => endCloseQuestion(7, 3))
  cleanup()
})
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const pad: ViewInfo = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Notes', backend: 'up', dirty: true, hosts: ['tab'] }
const LAYOUT: Layout = { main: [{ kind: 'view', placement: 7 }], left: [], right: [], bottom: [], overlays: [], slots: [] } as unknown as Layout

/** The window's dialog host, asked about closing Pad (question 3); what the daemon was told and what was noticed. */
function asked(answerClose: () => unknown = () => ({})) {
  const notices: string[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map(),
    views: new Map([[7, pad]]),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    actions: {},
    notice: (t: string) => void notices.push(t),
  } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <DialogHost />
      </HereContext.Provider>
    </WinContext.Provider>,
    { views: [pad], answer: ((m: string) => (m === 'view.answerClose' ? answerClose() : {})) as never },
  )
  act(() => askDialog({ kind: 'closeView', placement: 7, ask: 3 }))
  return { ...r, notices }
}

const question = () => screen.queryByRole('dialog', { name: 'Close Notes?' })

describe('the question before closing an unsaved view', () => {
  it('ends when the view is saved meanwhile, or gone', { timeout: 2000 }, () => {
    const saved = asked()
    expect(question()).toBeTruthy()
    saved.update((m) => ({ ...m, views: { ...m.views, 7: { ...pad, dirty: false } } }))
    expect(question()).toBeNull()
    cleanup()
    const gone = asked()
    expect(question()).toBeTruthy()
    gone.update((m) => ({ ...m, views: {} }))
    expect(question()).toBeNull()
  })

  it('ends when the daemon says that question ended; another question’s end does not end it', { timeout: 2000 }, () => {
    asked()
    // Another view's question, and an earlier question about this view, answered meanwhile.
    act(() => endCloseQuestion(8, 3))
    act(() => endCloseQuestion(7, 2))
    expect(question()).toBeTruthy()
    act(() => endCloseQuestion(7, 3))
    expect(question()).toBeNull()
  })

  it('an answer that came too late says the view was kept', { timeout: 2000 }, async () => {
    const r = asked(() => Promise.reject(new ProtocolError('refused', 'no such question')))
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close without saving' })))
    expect(r.calls.some((c) => c.method === 'view.answerClose')).toBe(true)
    expect(question()).toBeNull()
    expect(r.notices).toEqual(['That question had already ended, so Notes was kept. Close it again to be asked again.'])
  })
})

const sleeper: TabInfo = { terminal: 1, project: 'p1', title: 'sleeper', kind: 'command', argv: ['sleep', '300'], run: 1, state: { kind: 'running' } }
const shell: TabInfo = { terminal: 2, project: 'p1', title: 'zsh', kind: 'shell', argv: null, run: 1, state: { kind: 'running' } }

/** The window's dialog host, asked about closing `t`; what was closed, what the daemon was told and what was noticed. */
function asking(t: TabInfo, update: () => unknown = () => ({})) {
  const notices: string[] = []
  const closes: unknown[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map([[t.terminal, t]]),
    views: new Map(),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    actions: { close: (terminals: number[], o: unknown) => void closes.push([terminals, o]) },
    notice: (text: string) => void notices.push(text),
  } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <DialogHost />
      </HereContext.Provider>
    </WinContext.Provider>,
    { answer: ((m: string) => (m === 'project.update' ? update() : {})) as never },
  )
  const ask = () => act(() => askDialog({ kind: 'close', terminals: [t.terminal] }))
  ask()
  return { ...r, notices, closes, ask }
}
const dialog = (name: string) => screen.getByRole('dialog', { name: `Close ${name}?` })
const never = () => screen.getByRole('checkbox', { name: 'Don’t ask again in this project' }) as HTMLInputElement

describe('the question before closing one tab', () => {
  it('names the tab, says what closing stops, and offers not to ask again here', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    const d = dialog('sleeper')
    expect(d.querySelector('li')?.textContent).toContain('sleeper')
    expect(d.textContent).toContain('▲ sleeper is still running; closing stops it.')
    expect(never().checked).toBe(false)
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[[1], { asked: true }]])
    expect(r.calls.some((c) => c.method === 'project.update')).toBe(false)
  })

  it('an idle tab asked about has no line about stopping it', { timeout: 2000 }, () => {
    asking(shell)
    expect(dialog('zsh').textContent).not.toContain('still running')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('ticked, the tab closes and this project stops asking', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.calls).toContainEqual({ method: 'project.update', params: { project: 'p1', askBeforeClose: 'never' } })
    expect(r.closes).toEqual([[[1], { asked: true }]])
  })

  it('ticked and cancelled, nothing changes, and the next question starts unticked', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
    expect(r.closes).toEqual([])
    expect(r.calls.some((c) => c.method === 'project.update')).toBe(false)
    r.ask()
    expect(never().checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('closes the tab even when the project could not be changed, and says so', { timeout: 2000 }, async () => {
    const r = asking(sleeper, () => {
      throw new ProtocolError('unavailable', 'the store is busy')
    })
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[[1], { asked: true }]])
    expect(r.notices).toHaveLength(1)
    expect(r.notices[0]).toMatch(/^harbor still asks before closing a tab\./)
  })
})

describe('the question before closing a plugin view, under Always', () => {
  const saved: ViewInfo = { ...pad, dirty: false }
  function askingView() {
    const notices: string[] = []
    const closes: unknown[] = []
    const win = {
      project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
      layout: LAYOUT,
      tabs: new Map(),
      views: new Map([[7, saved]]),
      view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
      guest: false,
      actions: { closeView: (placement: number, o: unknown) => void closes.push([placement, o]) },
      notice: (text: string) => void notices.push(text),
    } as unknown as Win
    const r = renderInApp(
      <WinContext.Provider value={win}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
          <DialogHost />
        </HereContext.Provider>
      </WinContext.Provider>,
      { views: [saved] },
    )
    act(() => askDialog({ kind: 'closeViewAsk', placement: 7 }))
    return { ...r, notices, closes }
  }

  it('names the view and its plugin, closes it on yes, and can stop asking in this project', { timeout: 2000 }, async () => {
    const r = askingView()
    const d = screen.getByRole('dialog', { name: 'Close Notes?' })
    expect(d.querySelector('li')?.textContent).toContain('Notes')
    expect(d.querySelector('li')?.textContent).toContain('Pad')
    expect(d.textContent).not.toContain('still running')
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[7, { asked: true }]])
    expect(r.calls).toContainEqual({ method: 'project.update', params: { project: 'p1', askBeforeClose: 'never' } })
  })

  it('Cancel keeps it', { timeout: 2000 }, async () => {
    const r = askingView()
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
    expect(r.closes).toEqual([])
  })
})

const share = () => act(() => askDialog({ kind: 'share' }))

/** Asks for a link for Ana, and closes the dialog before the answer. */
const leave = async () => {
  share()
  fireEvent.change(await screen.findByLabelText('For'), { target: { value: 'Ana' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
}

describe('the Share dialog', () => {
  const PROJECTS = [
    { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: '/tmp/harbor' },
    { id: 'p2', name: 'quarry', color: 'blue', open: true, folder: '/tmp/quarry' },
  ] as const
  /** A window that shows p1, then what `show` says; the invites are answered by hand. */
  function sharing() {
    const answers: ((made: unknown) => void)[] = []
    let show!: (project: number) => void
    const view = { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} }
    function Window() {
      const [at, setAt] = useState(0)
      show = (n) => act(() => setAt(n))
      const win = { project: PROJECTS[at], layout: LAYOUT, tabs: new Map(), views: new Map(), rooms: new Map(), files: new Map(), view, guest: false, actions: {}, notice: () => {} } as unknown as Win
      return (
        <WinContext.Provider value={win}>
          <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
            <DialogHost />
          </HereContext.Provider>
        </WinContext.Provider>
      )
    }
    renderInApp(<Window />, { projects: [...PROJECTS], answer: ((m: string) => (m === 'access.invite' ? new Promise((ok) => answers.push(ok)) : {})) as never })
    const answer = () => act(async () => answers[0]!({ invite: 'i1', link: 'https://box.example/join#secret', expiresAt: '2026-12-15T21:00:00Z' }))
    return { answer, show: (n: number) => show(n) }
  }

  it('closed while its link is being made, shows the link when it opens again', { timeout: 5000 }, async () => {
    const w = sharing()
    await leave()
    await w.answer()
    share()
    expect(screen.getByRole('dialog').textContent).toContain('Link for Ana')
    expect((screen.getByLabelText('Invite link') as HTMLInputElement).value).toBe('https://box.example/join#secret')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  })

  it.each(['before', 'after'])('a link that came %s the window went to another project is only in its own project’s dialog', { timeout: 5000 }, async (when) => {
    const w = sharing()
    await leave()
    if (when === 'before') await w.answer()
    w.show(1)
    if (when === 'after') await w.answer()
    share()
    const other = await screen.findByRole('dialog', { name: 'Share quarry' })
    expect(other.textContent).not.toContain('Ana')
    expect(screen.queryByLabelText('Invite link')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    w.show(0)
    share()
    expect(screen.getByRole('dialog', { name: 'Share harbor' }).textContent).toContain('Link for Ana')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  })
})

const trashDialog = () => screen.queryByRole('dialog', { name: 'Move notes.md to the Trash?' })
const goes = (kind: 'dir' | 'file' | 'link', files = 0, more = false) => whatGoes({ kind, files, more })

describe('the question about the Trash', () => {
  const ASK = { ask: 5, plugin: 'dev.x.tree', path: 'src/deep/no\u202Etes.md', kind: 'file', files: 0, more: false } as const
  const trash = (over = {}) => {
    const said: boolean[] = []
    act(() => askDialog({ kind: 'trash', ask: { ...ASK, ...over }, answer: (yes) => void said.push(yes) }))
    return said
  }

  it('names the file, its folder and who asks, and Cancel has the keys', { timeout: 2000 }, () => {
    asked()
    const said = trash()
    expect(trashDialog()?.textContent).toContain('It is in src/deep/')
    expect(trashDialog()?.textContent).toContain('dev.x.tree asked for this.')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }))
    expect(said[0]).toBe(true)
    expect(trashDialog()).toBeNull()
  })

  it('names what goes as the disk has it, however long its folder', { timeout: 2000 }, () => {
    asked()
    trash({ path: `${'very/long/'.repeat(80)}two  spaces.md` })
    expect(screen.getByRole('dialog').querySelector('h1')?.textContent).toBe('Move two  spaces.md to the Trash?')
    expect(screen.getByRole('dialog').textContent).toMatch(/It is in ….*long\/very\/long\//)
    act(() => endTrashQuestion(5))
    const long = `${'n'.repeat(251)}.md`
    trash({ path: `src/${long}` })
    expect(screen.getByRole('dialog').querySelector('h1')?.textContent).toBe(`Move ${long} to the Trash?`)
  })

  it('says which folder it is in, when that is not this project', { timeout: 2000 }, () => {
    asked()
    trash({ project: 'p1' })
    expect(screen.getByRole('dialog').textContent).toContain('It is in src/deep/')
    expect(screen.getByRole('dialog').textContent).not.toContain('not in this one')
    act(() => endTrashQuestion(5))
    trash({ project: 'p2' })
    expect(screen.getByRole('dialog').textContent).toContain('It is in src/deep/ in another project, not in this one')
    act(() => endTrashQuestion(5))
    trash({ path: 'a.md', folder: '/home/me/Notes' })
    expect(screen.getByRole('dialog').textContent).toContain('It is in /home/me/Notes/')
  })

  it('another dialog in its place is a no, and so is its end', { timeout: 2000 }, () => {
    asked()
    const said = trash()
    act(() => askDialog({ kind: 'closeView', placement: 7, ask: 3 }))
    expect(said).toEqual([false])
    const again = trash()
    act(() => endTrashQuestion(4))
    expect(trashDialog()).toBeTruthy()
    act(() => endTrashQuestion(5))
    expect([trashDialog(), again[0]]).toEqual([null, false])
  })

  it('says what goes', () => {
    expect(goes('file')).toBe('You can put it back from the Trash.')
    expect(goes('dir', 1)).toBe('The folder and the file in it go. You can put them back from the Trash.')
    expect(goes('dir', 1200)).toBe('The folder and its 1,200 files go. You can put them back from the Trash.')
    expect(goes('dir', 0)).toBe('The folder has no files in it. You can put it back from the Trash.')
    expect(goes('dir', 9000, true)).toContain('more than 9,000 files')
    expect(goes('link')).toBe('Only the link goes, not what it leads to. You can put it back from the Trash.')
  })
})
