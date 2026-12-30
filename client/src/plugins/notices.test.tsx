import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exact } from '../ui/exact.ts'
import type { EffectDeps } from './effects.ts'
import { acts } from './gesture.ts'
import { ARM_MS } from '../ui/armed.tsx'
import { toast, Toasts } from '../ui/toast.tsx'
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
beforeEach(async () => {
  // The card of a question, a chunk of its own, is there: its tests are of what it says.
  await import('./AskCard.tsx')
  vi.useFakeTimers()
})
/** The question is drawn once its card has come. */
const drawn = () => act(async () => {})
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const urls = () => [...document.querySelectorAll('.pask .url')].map((x) => x.textContent)
const link = (path: string) => ({ kind: 'follow', path, web: false }) as const
/** The yes of the question about this path, and the time until it takes a click. */
const openOf = (path: string) => [...document.querySelectorAll('.pask')].find((x) => x.textContent!.includes(path))!.querySelector<HTMLButtonElement>('.al-primary')!
/** A path past what a card shows at once. */
const long = (end: string) => `${'x/'.repeat(300)}${end}`
const armed = () => act(() => void vi.advanceTimersByTime(ARM_MS))
/** The question's yes, once it takes a click. */
const yes = (name: string) => {
  act(() => void vi.advanceTimersByTime(ARM_MS))
  fireEvent.click(button(name))
}

const NAMES = new Map([['dev.x.review', 'Reviewer']])
const REVIEWER = ['dev.x.review', 'Reviewer'] as const
const NOTES = ['dev.x.notes', 'Notes'] as const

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
    await drawn()
    expect(screen.getByText(/Reviewer wants to open/).textContent).toBe('Reviewer wants to open example.com')
    expect(done).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await act(async () => ran)
    expect(done).toEqual([])
    expect(screen.queryByText(/wants to open/)).toBeNull()
  })

  it('a link that a page follows is asked about by where it goes; it goes with its page', async () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    const gone = new AbortController()
    let file: Promise<boolean> = Promise.resolve(true)
    act(() => void (file = n.ask(NOTES, { kind: 'follow', path: '../b.md', web: false }, gone.signal)))
    await drawn()
    expect(document.querySelector('.pask .b')!.textContent).toBe('Notes wants to open a fileagentloft cannot tell whether you clicked this link, so it asks first. ../b.md')
    act(() => gone.abort())
    expect([await file, n.get()]).toEqual([false, []])
    let site: Promise<boolean> = Promise.resolve(false)
    act(() => void (site = n.ask(NOTES, { kind: 'follow', path: 'https://example.com/?secret', web: true })))
    await drawn()
    expect(screen.getByText(/Notes wants to open/).textContent).toBe('Notes wants to open example.com')
    expect(screen.getByText('https://example.com/?secret')).toBeTruthy()
    yes('Open')
    expect(await site).toBe(true)
  })

  it('the person’s Open opens it; a copy asks the same way', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'copy', text: 'abc123' }, click: false }, NAMES, n, NO_REVEAL, NO_FILES, d)))
    await drawn()
    yes('Copy')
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

  it.each([
    ['a link in its page', (path: string) => ({ kind: 'follow', path, web: true }) as const],
    ['its backend', (url: string) => ({ kind: 'open', url }) as const],
  ])('attack: a question never becomes another one as the person goes to press its Open (%s)', async (_, about) => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    const all: Promise<boolean>[] = []
    act(() => void all.push(n.ask(NOTES, about('https://good.example/'))))
    await drawn()
    act(() => void vi.advanceTimersByTime(ARM_MS))
    // The newest waits, and is a no for the one that waited; another plugin's stands beside it.
    act(() => void all.push(n.ask(NOTES, about('https://a.example/')), n.ask(NOTES, about('https://bad.example/?secret')), n.ask(REVIEWER, about('https://other.example/'))))
    await drawn()
    expect(urls()).toEqual(['https://good.example/', 'https://other.example/'])
    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[0]!)
    await drawn()
    expect([await all[0], await all[1]]).toEqual([true, false])
    // Its turn, and a second click of the same hand opens nothing.
    expect(urls()).toContain('https://bad.example/?secret')
    const bad = [...document.querySelectorAll('.pask')].find((x) => x.textContent!.includes('bad'))!.querySelector<HTMLButtonElement>('.al-primary')!
    expect(bad.disabled).toBe(true)
    fireEvent.click(bad)
    act(() => void vi.advanceTimersByTime(ARM_MS))
    expect(bad.disabled).toBe(false)
    fireEvent.click(bad)
    expect(await all[2]).toBe(true)
    expect(n.get()).toHaveLength(1)
  })

  it('two plugins with one name have a question each, and neither ends the other’s', async () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    const all: Promise<boolean>[] = []
    act(() => {
      for (const [id, path] of [['dev.a', 'a.md'], ['dev.b', 'b.md'], ['dev.a', 'waits.md'], ['dev.b', 'other.md']] as const) all.push(n.ask([id, 'Notes'], link(path)))
    })
    await drawn()
    expect(urls()).toEqual(['a.md', 'b.md'])
    armed()
    fireEvent.click(openOf('a.md'))
    await drawn()
    expect(urls()).toEqual(['b.md', 'waits.md'])
    armed()
    for (const path of ['b.md', 'waits.md']) fireEvent.click(openOf(path))
    await drawn()
    armed()
    fireEvent.click(openOf('other.md'))
    expect(await Promise.all(all)).toEqual([true, true, true, true])
  })

  it('attack: no two paths look the same, and of a long one the site or the name is read and the whole is there', async () => {
    const twins = ['a b.md', 'a  b.md', 'a\u00a0b.md', 'a\tb.md', 'a\nb.md', 'a b.md ', ' a b.md', 'a b\u200b.md', 'a b\u202e.md', 'a b\ufe0f.md', 'a b\u3164.md', 'a␣ b.md', 'a\\u{a0}b.md', 'a /b.md', 'a/ b.md', 'é', 'e\u0301']
    expect(new Set(twins.map(exact)).size).toBe(twins.length)
    expect([exact('docs/Übersicht é 1.md'), exact('a  b\u200b.md'), exact('\\')]).toEqual(['docs/Übersicht é 1.md', 'a␣␣b\\u{200b}.md', '\\u{5c}'])
    // One sign for another: the Kelvin sign for K, the ohm sign for the Greek letter; a Korean name whole, or in its parts.
    expect([exact('\u212Aey.md'), exact('\u2126'), exact('한.md')]).toEqual(['\\u{212a}ey.md', '\\u{2126}', '한.md'])
    expect(exact('한.md'.normalize('NFD'))).not.toBe('한.md'.normalize('NFD'))
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => void (n.ask(NOTES, link(long('docs/good.md'))), n.ask(REVIEWER, { kind: 'follow', path: `https://site.example/${long('?bad')}`, web: true })))
    await drawn()
    expect(urls()).toEqual(['…/docs/good.md', long('docs/good.md'), `https://site.example/${'x/'.repeat(300)}`.slice(0, 400) + '…', `https://site.example/${long('?bad')}`])
    expect(screen.getAllByText('All of it')).toHaveLength(2)
    expect(exact(long('n'.repeat(3000)))).toHaveLength(3600)
  })

  it('one that waits is gone with its page, and one behind a question whose page is gone has its turn', async () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    const [first, second] = [new AbortController(), new AbortController()]
    let all: Promise<boolean>[] = []
    act(() => void (all = [n.ask(NOTES, link('a.md'), first.signal), n.ask(NOTES, link('b.md'), second.signal)]))
    act(() => second.abort())
    expect(await all[1]).toBe(false)
    act(() => void all.push(n.ask(NOTES, link('c.md'))))
    act(() => first.abort())
    await drawn()
    expect(await all[0]).toBe(false)
    expect(urls()).toEqual(['c.md'])
    expect(button('Open').disabled).toBe(true)
  })

  it('attack: a question that comes under the pointer as others move takes no click at first', async () => {
    const watched: { look: () => void; on: Element[] }[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        readonly #its: { look: () => void; on: Element[] }
        constructor(look: () => void) {
          watched.push((this.#its = { look, on: [] }))
        }
        observe(e: Element) {
          this.#its.on.push(e)
        }
        disconnect() {}
      },
    )
    let top = 500
    const place = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, top, 400, 40))
    const n = new PluginNotices()
    render(
      <div className="toast-stack">
        <PluginNoticeList notices={n} />
      </div>,
    )
    act(() => void n.ask(NOTES, link('a.md')))
    await drawn()
    expect(watched[0]!.on).toEqual([document.querySelector('.toast-stack'), document.documentElement])
    const looks = () => act(() => watched[0]!.look())
    act(() => void vi.advanceTimersByTime(ARM_MS))
    looks()
    expect(button('Open').disabled, 'it stands where it was').toBe(false)
    top = 440
    looks()
    expect(button('Open').disabled).toBe(true)
    act(() => void vi.advanceTimersByTime(ARM_MS))
    expect(button('Open').disabled).toBe(false)
    place.mockRestore()
    vi.unstubAllGlobals()
  })

  it('attack: a card that a toast or another card moves takes no click at first, also where no size changes', async () => {
    // As the stack stands at the window's bottom: each one under a card puts it higher.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const all = [...document.querySelectorAll('.al-toast')]
      return new DOMRect(10, 500 - 50 * (all.length - all.indexOf(this)), 400, 40)
    })
    const n = new PluginNotices()
    render(
      <div className="toast-stack">
        <PluginNoticeList notices={n} />
        <Toasts />
      </div>,
    )
    const gone = new AbortController()
    act(() => {
      void n.ask(NOTES, link('a.md'), gone.signal)
      void n.ask(REVIEWER, link('b.md'))
      void n.ask(NOTES, link('c.md'))
    })
    await drawn()
    armed()
    expect([openOf('a.md').disabled, openOf('b.md').disabled]).toEqual([false, false])
    // A toast of core's own comes under them, and goes: the plugins' list keeps its size both times.
    await act(async () => toast('a.md is not there', { ms: 3000 }))
    expect([openOf('a.md').disabled, openOf('b.md').disabled], 'it came').toEqual([true, true])
    armed()
    expect(openOf('b.md').disabled).toBe(false)
    await act(async () => void vi.advanceTimersByTime(2000))
    expect(screen.queryByText('a.md is not there')).toBeNull()
    expect([openOf('a.md').disabled, openOf('b.md').disabled], 'it went').toEqual([true, true])
    armed()
    // One goes and the one that waited for it comes below: as many cards as before, and the other is where the first was.
    await act(async () => gone.abort())
    expect(urls()).toEqual(['b.md', 'c.md'])
    expect(openOf('b.md').disabled).toBe(true)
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
    await drawn()
    expect(screen.getByText('Reviewer wants to open a file')).toBeTruthy()
    expect(screen.getByText('src/a\\u{202e}.md')).toBeTruthy()
    expect(did).toEqual([])
    yes('Open')
    await act(async () => ran)
    expect(did).toHaveLength(1)
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { ...open, kind: 'openFileWith' }, click: false }, NAMES, n, NO_REVEAL, files)))
    await drawn()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await act(async () => ran)
    expect(did).toHaveLength(1)
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'downloadFile', project: 'p1', path: 'src' }, click: false }, NAMES, n, NO_REVEAL, files)))
    await drawn()
    expect(screen.getByText('Reviewer wants to give you a download')).toBeTruthy()
    yes('Download')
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
    await drawn()
    expect(screen.getByText('Reviewer wants to show Review')).toBeTruthy()
    expect(shown).toEqual([])
    yes('Show')
    await act(async () => ran)
    // The daemon knows nothing of this answer: it brings no overlay up for it.
    expect(shown).toEqual(['{"placement":6} false'])
  })
})
