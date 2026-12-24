// Windows on other computers' daemons. Each daemon's pages have a session of their own, which reaches that daemon only
// and holds the app's sign-in there; main has none. What main knows of such a daemon is what its page reports: a window
// the person has open, or, while there is none, one hidden page, so the project menu can say who needs them.

import electron from 'electron'
import type { BrowserWindow, Session } from 'electron'
import type { DaemonReport, DaemonRow } from '@agentloft/sdk/bridge.ts'
import { PROTOCOL_VERSION, type ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { loadFailure, nameFor, NO_ANSWER, parseLink, partition, webOrigin, type Known, type KnownList } from './daemons.ts'
import { EVENTS, FIRST_RUN_ORIGIN } from './ipc.ts'
import { originFor, permitted, projectOf, remoteRequestAllowed, startUrl, type WindowKind } from './windows.ts'

export type Project = Extract<WindowKind, { kind: 'project' }>
export interface Win {
  window: BrowserWindow
  kind: WindowKind
  /** When it last had the focus. */
  at: number
}

export interface RemoteDeps {
  known: KnownList
  wins: () => Iterable<Win>
  open: (kind: Project) => BrowserWindow
  /** The local daemon's port: what a site framed there may not reach. */
  localPort: () => number | null
  /** Sets up the app's own scheme on a session (the "does not answer" page). */
  serveApp: (s: Session) => void
  /** Something the list of daemons shows has changed. */
  changed: () => void
  newClient: (origin: string, daemon: string, client: { id: string; name: string }) => void
}

const RETRY_MS = 5000
const CONNECT_MS = 20_000
const LEAVE_MS = 3000

type State = { state: DaemonRow['state']; needs: number; projects: number; protocol: number }

const LINK_FAILED: Record<Extract<DaemonReport, { kind: 'linkFailed' }>['reason'], string> = {
  spent: 'This link has expired or was already used. Make a new one there with aloft link.',
  missing: 'This link is incomplete. Paste the whole line that aloft link printed.',
  limited: 'Too many tries there. Wait a minute, then connect again.',
  refused: 'This link does not work. Make a new one there with aloft link.',
  unreachable: 'It stopped answering. Try again.',
}

export function remotes(d: RemoteDeps) {
  const states = new Map<string, State>()
  const sessions = new Set<string>()
  /** Told what one page of that daemon reports, or why it did not load. */
  const waiting = new Map<string, { page: number; tell: (r: DaemonReport | { kind: 'failed'; why: string }) => void }>()
  /** Being connected or forgotten: no hidden page is opened there meanwhile. */
  const busy = new Set<string>()

  const of = (origin: string): { rec: Win; kind: Project }[] =>
    [...d.wins()].flatMap((rec) => (rec.kind.kind === 'project' && rec.kind.remote === origin && !rec.window.isDestroyed() ? [{ rec, kind: rec.kind }] : []))
  const seen = (origin: string) => of(origin).filter((w) => !w.kind.hidden)

  function set(origin: string, s: State | null): void {
    if (s) states.set(origin, s)
    else states.delete(origin)
    d.changed()
  }
  const away = (origin: string) => {
    const s = states.get(origin)
    if (s?.state !== 'away') set(origin, { projects: 0, protocol: PROTOCOL_VERSION, ...s, state: 'away', needs: 0 })
  }

  function prepare(origin: string): Session {
    const s = electron.session.fromPartition(partition(origin))
    if (sessions.has(origin)) return s
    sessions.add(origin)
    s.setPermissionRequestHandler((_wc, permission, cb, details) => cb(webOrigin(details.requestingUrl) === origin && permitted(permission, details.requestingUrl, origin)))
    s.setPermissionCheckHandler((_wc, permission, requesting) => webOrigin(requesting) === origin && permitted(permission, requesting, origin))
    s.setDevicePermissionHandler(() => false)
    s.webRequest.onBeforeRequest((r, cb) => cb({ cancel: !remoteRequestAllowed(r.url, r.resourceType === 'mainFrame', origin, d.localPort()) }))
    s.on('will-download', (e) => e.preventDefault())
    d.serveApp(s)
    return s
  }

  /** Watches a window's page: one that does not load says so in the window, and is tried again until it does. */
  function watchLoad(w: BrowserWindow, kind: Project): void {
    const origin = originFor(kind)
    const wc = w.webContents
    const s = prepare(origin)
    /** The page to go back to; never the one-time link. */
    let want = startUrl({ ...kind, link: undefined })
    let timer: ReturnType<typeof setTimeout> | null = null
    const again = () => {
      timer = null
      if (w.isDestroyed()) return
      s.fetch(`${origin}/`, { cache: 'no-store', signal: AbortSignal.timeout(RETRY_MS) }).then(
        (r) => (w.isDestroyed() ? undefined : r.status < 500 ? void wc.loadURL(want).catch(() => {}) : retry()),
        () => retry(),
      )
    }
    const retry = () => {
      if (!w.isDestroyed()) timer ??= setTimeout(again, RETRY_MS)
    }
    const failed = (why: string) => {
      away(origin)
      const told = waiting.get(origin)
      if (told?.page === wc.id) return told.tell({ kind: 'failed', why })
      const name = d.known.get(origin)?.name ?? new URL(origin).host
      void wc.loadURL(`${FIRST_RUN_ORIGIN}/away.html#${encodeURIComponent(JSON.stringify({ name, origin, why: why === NO_ANSWER ? '' : why }))}`).catch(() => {})
      retry()
    }
    const at = (url: string) => {
      if (webOrigin(url) !== origin || /^\/(open|join)(\/|$)/.test(new URL(url).pathname)) return
      want = url
      const known = d.known.get(origin)
      const last = projectOf(url)
      if (known && last && !kind.hidden) void d.known.put({ ...known, last })
    }
    wc.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
      // -3: another load took its place.
      if (isMainFrame && code !== -3) failed(loadFailure(code, description))
    })
    // The window's guard refuses it (`guard`); the person hears why.
    wc.on('will-redirect', (e) => {
      const to = webOrigin(e.url)
      if (e.isMainFrame && to !== origin) failed(`It sends this address on to ${to ?? 'another one'}. Use a link that starts with that.`)
    })
    wc.on('did-navigate', (_e, url, status) => {
      // A proxy that is up while the daemon behind it is not.
      if (webOrigin(url) === origin && status >= 400) return failed(`Something answers there with an error (${status}), and it is not agentloft.`)
      at(url)
    })
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) at(url)
    })
    w.on('closed', () => {
      if (timer) clearTimeout(timer)
    })
  }

  function report(origin: string, r: DaemonReport, page: number): void {
    if (r.kind === 'here') {
      set(origin, { state: 'answering', needs: r.needs, projects: r.projects, protocol: r.protocol })
      const known = d.known.get(origin)
      const name = nameFor(origin, r.computer, d.known.all())
      if (known && r.computer && known.name !== name) void d.known.put({ ...known, name }).then(d.changed)
      if (known) for (const c of r.newClients) d.newClient(origin, known.name, c)
    } else if (r.kind === 'away') away(origin)
    else if (r.kind === 'notAllowed') set(origin, { needs: 0, projects: 0, protocol: PROTOCOL_VERSION, state: 'notAllowed' })
    const w = waiting.get(origin)
    if (w?.page === page) w.tell(r)
  }

  /** Brings a window forward, or opens one. False when it must not open one more. */
  function show(origin: string, project: ProjectId | null | undefined, o: { another?: boolean; terminal?: number } = {}): void {
    const wins = seen(origin).toSorted((a, b) => b.rec.at - a.rec.at)
    const found = o.another ? undefined : project === undefined ? wins[0] : wins.find((w) => projectOf(w.rec.window.webContents.getURL()) === project)
    if (found) {
      if (found.rec.window.isMinimized()) found.rec.window.restore()
      found.rec.window.focus()
      if (o.terminal !== undefined) found.rec.window.webContents.send(EVENTS.show, o.terminal)
      return
    }
    d.open({ kind: 'project', port: 0, remote: origin, project: project ?? d.known.get(origin)?.last ?? null, ...(o.terminal === undefined ? {} : { terminal: o.terminal }) })
  }

  /** One hidden page for each daemon the person has no window on, and none for the others. */
  function watch(): void {
    for (const { origin } of d.known.all()) {
      if (busy.has(origin)) continue
      const hidden = of(origin).filter((w) => w.kind.hidden && !w.kind.link)
      if (seen(origin).length) for (const w of hidden) w.rec.window.destroy()
      else if (!hidden.length) d.open({ kind: 'project', port: 0, remote: origin, project: null, hidden: true })
    }
  }

  /** Signs in with a pasted link, in a window nobody sees until it is in. Null, or what went wrong. */
  async function connect(text: string): Promise<string | null> {
    const link = parseLink(text)
    if ('error' in link) return link.error
    const { origin } = link
    if (busy.size) return 'Something else is still under way. Try again in a moment.'
    busy.add(origin)
    try {
      return await signIn(origin, link.url)
    } finally {
      busy.delete(origin)
      watch()
    }
  }

  async function signIn(origin: string, url: string): Promise<string | null> {
    const host = new URL(origin).host
    const kind: Project = { kind: 'project', port: 0, remote: origin, project: null, hidden: true, link: url }
    let timer: ReturnType<typeof setTimeout> | undefined
    // What the old sign-in's pages say does not count, and they would keep its storage in use.
    for (const w of of(origin)) w.rec.window.destroy()
    const w = d.open(kind)
    const answer = new Promise<DaemonReport | { kind: 'failed'; why: string }>((done) => {
      waiting.set(origin, { page: w.webContents.id, tell: (r) => void (r.kind !== 'away' && done(r)) })
      timer = setTimeout(() => done({ kind: 'failed', why: 'It did not sign this app in.' }), CONNECT_MS)
    })
    const r = await answer
    clearTimeout(timer)
    waiting.delete(origin)
    if (r.kind !== 'here') {
      if (!w.isDestroyed()) w.destroy()
      if (r.kind === 'linkFailed') return LINK_FAILED[r.reason]
      return r.kind === 'failed' ? `Could not connect to ${host}. ${r.why}` : LINK_FAILED.refused
    }
    kind.hidden = false
    delete kind.link
    const last = w.isDestroyed() ? null : projectOf(w.webContents.getURL())
    await d.known.put({ ...d.known.get(origin), origin, name: nameFor(origin, r.computer, d.known.all()), ...(last ? { last } : {}) })
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
    }
    d.changed()
    return null
  }

  /** Forgets a daemon: its page gives up this app's access there, when it can; then the app's storage for it goes. */
  async function forget(origin: string): Promise<void> {
    if (busy.size) throw new Error('something else is still under way')
    busy.add(origin)
    try {
      await leave(origin)
    } finally {
      busy.delete(origin)
      watch()
    }
  }

  async function leave(origin: string): Promise<void> {
    const page = of(origin)[0]
    if (page && states.get(origin)?.state === 'answering') {
      let timer: ReturnType<typeof setTimeout> | undefined
      await new Promise<void>((done) => {
        waiting.set(origin, { page: page.rec.window.webContents.id, tell: (r) => void (r.kind === 'notAllowed' && done()) })
        timer = setTimeout(done, LEAVE_MS)
        page.rec.window.webContents.send(EVENTS.leave)
      })
      clearTimeout(timer)
      waiting.delete(origin)
    }
    await d.known.remove(origin)
    for (const w of of(origin)) w.rec.window.destroy()
    const s = prepare(origin)
    await Promise.all([s.clearStorageData(), s.clearCache(), s.clearAuthCache(), s.closeAllConnections()])
    set(origin, null)
  }

  const row = (k: Known, current: string | undefined): DaemonRow => {
    const s = states.get(k.origin)
    const version = !s || s.state !== 'answering' || s.protocol === PROTOCOL_VERSION ? null : s.protocol < PROTOCOL_VERSION ? 'older' : 'newer'
    return { id: k.origin, name: k.name, url: k.origin, state: s?.state ?? 'away', needs: s?.needs ?? 0, projects: s?.projects ?? 0, current: k.origin === current, version }
  }

  return { watchLoad, report, show, watch, connect, forget, seen, rows: (current?: string) => d.known.all().map((k) => row(k, current)) }
}
