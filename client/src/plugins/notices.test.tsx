import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectDeps } from './effects.ts'
import { acts } from './gesture.ts'
import { NOTICE_MS, noticeHere, PluginNoticeList, PluginNotices, runEffect, type FileEffects, type Reveal } from './notices.tsx'

const app = vi.hoisted(() => ({ bridge: null as object | null, appWindow: null as object | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  get bridge() {
    return app.bridge
  },
  get appWindow() {
    return app.appWindow
  },
  remoteWindow: null,
}))

afterEach(() => {
  app.bridge = app.appWindow = null
  vi.restoreAllMocks()
  cleanup()
  vi.useRealTimers()
})
beforeEach(() => void vi.useFakeTimers())

const NAMES = new Map([['dev.x.review', 'Reviewer']])

const NO_FILES = async () => {}

function deps() {
  const done: string[] = []
  const d: EffectDeps = {
    openLink: async (url) => void done.push(`open ${url}`),
    copy: async (text) => (done.push(`copy ${text}`), true),
  }
  return { d, done }
}

const fail: FileEffects = () => Promise.reject(new Error('there is no such file'))

describe('a plugin’s notices', () => {
  it('one for a project shows only in that project’s windows; one for none, in every window', { timeout: 2000 }, () => {
    const n = { plugin: 'dev.x.review', text: 'Done', level: 'info' } as const
    expect(noticeHere({ ...n, project: 'p1' }, 'p1')).toBe(true)
    expect(noticeHere({ ...n, project: 'p1' }, 'p2')).toBe(false)
    expect(noticeHere({ ...n, project: 'p1' }, null)).toBe(false)
    expect(noticeHere(n, 'p2')).toBe(true)
    expect(noticeHere(n, null)).toBe(true)
  })

  it('shows one in the plugin’s name, and drops it after its time', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('Reviewer', '3 files reviewed', 'info'))
    expect(screen.getByText('Reviewer: 3 files reviewed')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(NOTICE_MS.info - 1))
    expect(screen.queryByText('Reviewer: 3 files reviewed')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(1))
    expect(screen.queryByText('Reviewer: 3 files reviewed')).toBeNull()
  })

  it('an error stays longer, and can be dismissed', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('Reviewer', 'cannot reach GitHub', 'error'))
    act(() => void vi.advanceTimersByTime(NOTICE_MS.info))
    expect(screen.getByText('Reviewer: cannot reach GitHub')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Reviewer: cannot reach GitHub')).toBeNull()
  })

  it('plugin text is drawn as text', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('<b>agentloft</b>', '<img src=x onerror=alert(1)>', 'warn'))
    expect(screen.getByText('<b>agentloft</b>: <img src=x onerror=alert(1)>')).toBeTruthy()
    expect(document.querySelector('img')).toBeNull()
  })
})

const NO_REVEAL: Reveal = { name: () => null, show: () => {} }

describe('a backend’s effects in this client', () => {
  it('right after the person’s press, a link opens at once', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'https://example.com/pr/1' }, click: true }, NAMES, n, NO_REVEAL, NO_FILES, d)
    expect(done).toEqual(['open https://example.com/pr/1'])
    expect(n.get()).toEqual([])
  })

  it('without a press it asks first, in the plugin’s name; Not now does nothing', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'https://example.com/pr/1' }, click: false }, NAMES, n, NO_REVEAL, NO_FILES, d)))
    expect(screen.getByText(/Reviewer wants to open/).textContent).toBe('Reviewer wants to open example.com')
    expect(done).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await act(async () => ran)
    expect(done).toEqual([])
    expect(screen.queryByText(/wants to open/)).toBeNull()
  })

  it('the person’s Open opens it; a copy asks the same way', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'copy', text: 'abc123' }, click: false }, NAMES, n, NO_REVEAL, NO_FILES, d)))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await act(async () => ran)
    expect(done).toEqual(['copy abc123'])
  })

  it('only web and mail links: anything else is never asked about', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'file:///etc/passwd' }, click: true }, NAMES, n, NO_REVEAL, NO_FILES, d)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'javascript:alert(1)' }, click: false }, NAMES, n, NO_REVEAL, NO_FILES, d)
    expect(done).toEqual([])
    expect(n.get()).toEqual([])
  })

  it('a newer ask from the same plugin replaces the older, which counts as no', async () => {
    const n = new PluginNotices()
    const first = n.ask('Reviewer', { kind: 'open', url: 'https://a.example/' })
    void n.ask('Reviewer', { kind: 'open', url: 'https://b.example/' })
    expect(await first).toBe(false)
    expect(n.get()).toHaveLength(1)
  })

  it('reveal shows a terminal or a view of this window; focus also gives the view the keys', async () => {
    const shown: string[] = []
    const reveal: Reveal = { name: (t) => ('terminal' in t ? 'server' : 'Review'), show: (t, keys, click) => void shown.push(`${JSON.stringify(t)} ${keys} ${click}`) }
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { terminal: 7 } }, click: true }, NAMES, new PluginNotices(), reveal, NO_FILES)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'focus', placement: 6 }, click: true }, NAMES, new PluginNotices(), reveal, NO_FILES)
    // Its own view, shown again: the page it asks the keys for gets them.
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 6 } }, click: true }, NAMES, new PluginNotices(), reveal, NO_FILES)
    expect(shown).toEqual(['{"terminal":7} false true', '{"placement":6} true true', '{"placement":6} true true'])
  })

  it('a file opens at once after a click, and only once the person says so without one', async () => {
    const did: string[] = []
    const files: FileEffects = async (fx, by) => void did.push(`${by} ${fx.kind} ${'path' in fx ? fx.path : ''}`)
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    const open = { kind: 'openFile', project: 'p1', path: 'src/a\u202E.md', keep: false } as const
    await runEffect({ plugin: 'dev.x.review', effect: { ...open, path: 'a.md' }, click: true }, NAMES, n, NO_REVEAL, files)
    expect(did.splice(0)).toEqual(['dev.x.review openFile a.md'])
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: open, click: false }, NAMES, n, NO_REVEAL, files)))
    expect(screen.getByText('Reviewer wants to open a file')).toBeTruthy()
    expect(screen.getByText('src/a.md')).toBeTruthy()
    expect(did).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await act(async () => ran)
    expect(did).toHaveLength(1)
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { ...open, kind: 'openFileWith' }, click: false }, NAMES, n, NO_REVEAL, files)))
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await act(async () => ran)
    expect(did).toHaveLength(1)
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'downloadFile', project: 'p1', path: 'src' }, click: false }, NAMES, n, NO_REVEAL, files)))
    expect(screen.getByText('Reviewer wants to give you a download')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await act(async () => ran)
    expect(did.at(-1)).toBe('dev.x.review downloadFile src')
  })

  it('a click is used up before what it asked for is done, but for the doors of the app on this computer', async () => {
    const order: string[] = []
    vi.spyOn(acts, 'came').mockImplementation(() => void order.push('came'))
    let at: number | undefined
    const files: FileEffects = async (_fx, _by, pressed) => {
      at = pressed
      order.push('begins')
      await Promise.resolve()
      order.push('done')
    }
    const ran = (click = true) => runEffect({ plugin: 'dev.x.review', effect: { kind: 'downloadFile', project: 'p1', path: 'src' }, click }, NAMES, new PluginNotices(), NO_REVEAL, files)
    acts.of(true)
    vi.advanceTimersByTime(1500)
    await ran()
    expect(order.splice(0)).toEqual(['came', 'begins', 'done'])
    expect(performance.now() - at!, 'since the click').toBe(1500)
    // The app's window on another computer: a download there takes minutes.
    app.appWindow = {}
    await ran()
    expect(order.splice(0)).toEqual(['came', 'begins', 'done'])
    app.bridge = app.appWindow
    await ran()
    expect(order).toEqual(['begins', 'done', 'came'])
  })

  it('a click handed on is used up here too: before the page comes to the front, and once the link is open', async () => {
    const order: string[] = []
    vi.spyOn(acts, 'came').mockImplementation(() => void order.push('came'))
    const reveal: Reveal = { name: () => 'the mail', show: () => void order.push('show') }
    const front = { plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 7 } }, click: true } as const
    await runEffect({ ...front, handed: true }, NAMES, new PluginNotices(), reveal, NO_FILES)
    expect(order.splice(0)).toEqual(['came', 'show'])
    // The plugin's own click: as before.
    await runEffect(front, NAMES, new PluginNotices(), reveal, NO_FILES)
    expect(order.splice(0)).toEqual(['show'])
    const d: EffectDeps = { ...deps().d, openLink: async () => void order.push('open') }
    const page = { plugin: 'dev.x.review', effect: { kind: 'open', url: 'https://example.com/auth' }, click: true, handed: true } as const
    await runEffect(page, NAMES, new PluginNotices(), NO_REVEAL, NO_FILES, d)
    expect(order.splice(0)).toEqual(['open', 'came'])
    // A link of the plugin's own, too: that act goes to no other plugin any more. Not a copy, nor what asks first.
    const { handed: _, ...own } = page
    await runEffect(own, NAMES, new PluginNotices(), NO_REVEAL, NO_FILES, d)
    expect(order.splice(0)).toEqual(['open', 'came'])
    await runEffect({ ...own, effect: { kind: 'copy', text: 'x' } }, NAMES, new PluginNotices(), NO_REVEAL, NO_FILES, d)
    expect(order).toEqual([])
  })

  it('a click handed on for a view that is not this window’s to show is used up here all the same', async () => {
    const came = vi.spyOn(acts, 'came').mockImplementation(() => {})
    const n = new PluginNotices()
    const elsewhere = { plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 7 } }, click: true } as const
    await runEffect({ ...elsewhere, handed: true }, NAMES, n, NO_REVEAL, NO_FILES)
    expect(came).toHaveBeenCalledTimes(1)
    // The plugin's own click is not touched, as before.
    await runEffect(elsewhere, NAMES, n, NO_REVEAL, NO_FILES)
    expect(came).toHaveBeenCalledTimes(1)
    expect(n.get()).toEqual([])
  })

  it('a click handed on that nothing came of is used up here, and nothing is shown', async () => {
    const came = vi.spyOn(acts, 'came').mockImplementation(() => {})
    const n = new PluginNotices()
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'nothing' }, click: true, handed: true }, NAMES, n, NO_REVEAL, NO_FILES, deps().d)
    expect(came).toHaveBeenCalledTimes(1)
    expect(n.get()).toEqual([])
  })

  it('a click on core’s own button that was handed on is not left to the page that comes to the front', async () => {
    const word = { isActive: false, hasBeenActive: true }
    vi.stubGlobal('navigator', { userActivation: word })
    const picker = HTMLInputElement.prototype.showPicker
    HTMLInputElement.prototype.showPicker = () => void (word.isActive = false)
    try {
      // No page's act is left over.
      acts.spend()
      word.isActive = true
      acts.own()
      const left: boolean[] = []
      const reveal: Reveal = { name: () => 'the mail', show: () => void left.push(word.isActive) }
      await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 7 } }, click: true, handed: true }, NAMES, new PluginNotices(), reveal, NO_FILES)
      expect(left).toEqual([false])
    } finally {
      HTMLInputElement.prototype.showPicker = picker
      vi.unstubAllGlobals()
    }
  })

  it('says why a file did not open, since the plugin does not hear', async () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    await act(async () => runEffect({ plugin: 'dev.x.review', effect: { kind: 'openFile', project: 'p1', path: 'a.md', keep: false }, click: true }, NAMES, n, NO_REVEAL, fail))
    expect(screen.getByText('Reviewer: there is no such file')).toBeTruthy()
  })

  it('without a click a reveal asks first; one not this window’s to show is dropped', async () => {
    const shown: string[] = []
    const reveal: Reveal = { name: (t) => ('placement' in t && t.placement === 6 ? 'Review' : null), show: (t, _keys, click) => void shown.push(`${JSON.stringify(t)} ${click}`) }
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 9 } }, click: false }, NAMES, n, reveal, NO_FILES)
    expect(n.get()).toEqual([])
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 6 } }, click: false }, NAMES, n, reveal, NO_FILES)))
    expect(screen.getByText('Reviewer wants to show Review')).toBeTruthy()
    expect(shown).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    await act(async () => ran)
    // The daemon knows nothing of this answer: it brings no overlay up for it.
    expect(shown).toEqual(['{"placement":6} false'])
  })
})
