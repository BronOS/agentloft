// Windows on other computers' daemons. Each daemon's pages have a session of their own, which reaches that daemon only
// and holds the app's sign-in there; main has none. One reached over SSH has a tunnel too (`tunnels.ts`): while that is
// down its port here is anyone's, so nothing of its pages goes out. What main knows of such a daemon is what its page reports: a window
// the person has open, or, while there is none, one hidden page, so the project menu can say who needs them.

import electron from 'electron'
import type { BrowserWindow, Session } from 'electron'
import type { DaemonReport, DaemonRow } from '@agentloft/sdk/bridge.ts'
import { PROTOCOL_VERSION, type ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { addressOf, hostName, loadFailure, nameFor, NO_ANSWER, parseLink, partition, webOrigin, type Known, type KnownList } from './daemons.ts'
import { guardDownloads, type DownloadDeps } from './downloads.ts'
import { EVENTS, FIRST_RUN_ORIGIN } from './ipc.ts'
import { mayGoForGood } from './leaving.ts'
import { CANCELLED, hostOf, labelOf, saidWrong, sameServer, type Bare, type Has, type SshSpec, type Wrong } from './ssh.ts'
import { pickPort, type Ask, type Installer, type Tunnels } from './tunnels.ts'
import type { Offer } from './update.ts'
import { fill, originFor, permitted, projectOf, remoteRequestAllowed, startUrl, type WindowKind } from './windows.ts'

export type Project = Extract<WindowKind, { kind: 'project' }>
export interface Win {
  window: BrowserWindow
  kind: WindowKind
  /** When it last had the focus. */
  at: number
}

export interface RemoteDeps {
  known: KnownList
  tunnels: Tunnels
  wins: () => Iterable<Win>
  open: (kind: Project) => BrowserWindow
  /** Where a download goes, and how it is said that one does not. */
  saving: Pick<DownloadDeps, 'folder' | 'say'>
  /** The local daemon's port: what a site framed there may not reach. */
  localPort: () => number | null
  /** Sets up the app's own scheme on a session (the "does not answer" page). */
  serveApp: (s: Session) => void
  /** The page of this id saves, or keeps, what is typed in it; null when it has nothing, else whether it still has the only
   * copy of a text. */
  leaving: (page: number) => Promise<boolean> | null
  /** The same for each of these, before their windows go. False: the person goes back to the text of one. `drafts`: what the
   * pages stored goes too, so a text with a draft there is asked about as well. */
  mayGo: (pages: number[], drafts?: boolean, gave?: (id: number) => void) => Promise<boolean>
  /** The update this app can bring to a server, from what that said of itself. */
  offer: (has: Has | null, spec: SshSpec) => Offer | null
  /** Whether a server's release is older than this app. */
  older: (release: string | null) => boolean
  /** Something the list of daemons shows has changed. */
  changed: () => void
  newClient: (origin: string, daemon: string, client: { id: string; name: string }) => void
}

const RETRY_MS = 5000
const CONNECT_MS = 20_000
const LEAVE_MS = 3000
/** How long a daemon may be silent behind a tunnel that is up, before the tunnel is made again. */
const SILENT_MS = 30_000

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
  /** The connection being made, which Cancel gives up. */
  let trying: AbortController | null = null
  /** Daemons whose pages say they are away while their tunnel is up. */
  const silent = new Map<string, ReturnType<typeof setTimeout>>()
  /** Each window's page on such a daemon: shows why it is away, or tries it again at once. */
  const pages = new Map<number, { origin: string; shown: () => boolean; away: (why: string) => void; again: () => void }>()

  const of = (origin: string): { rec: Win; kind: Project }[] =>
    [...d.wins()].flatMap((rec) => (rec.kind.kind === 'project' && rec.kind.remote === origin && !rec.window.isDestroyed() ? [{ rec, kind: rec.kind }] : []))
  const seen = (origin: string) => of(origin).filter((w) => !w.kind.hidden)

  function set(origin: string, s: State | null): void {
    if (s) states.set(origin, s)
    else states.delete(origin)
    d.changed()
  }
  /** A page that was loaded goes on by itself, so only it can say that its daemon is gone from the tunnel's port. */
  function listen(origin: string, heard: boolean): void {
    if (heard || !d.tunnels.isUp(origin)) {
      clearTimeout(silent.get(origin))
      silent.delete(origin)
    } else if (!silent.has(origin)) {
      silent.set(
        origin,
        setTimeout(() => {
          silent.delete(origin)
          d.tunnels.renew(origin)
        }, SILENT_MS),
      )
    }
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
    const { host } = new URL(origin)
    s.webRequest.onBeforeRequest((r, cb) => {
      const down = d.tunnels.state(origin) !== null && !d.tunnels.isUp(origin) && new URL(r.url).host === host
      cb({ cancel: down || !remoteRequestAllowed(r.url, r.resourceType === 'mainFrame', origin, d.localPort()) })
    })
    guardDownloads(s, { origin: () => origin, window: (wc) => seen(origin).find((w) => w.rec.window.webContents === wc)?.rec.window ?? null, elsewhere: true, ...d.saving })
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
    let awayShown = false
    let misses = 0
    const again = () => {
      timer = null
      if (w.isDestroyed()) return
      // Its tunnel says when it is up (`tunnel`).
      if (d.tunnels.state(origin) !== null && !d.tunnels.isUp(origin)) return retry()
      if (++misses % 6 === 0) d.tunnels.renew(origin)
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
      showAway(why === NO_ANSWER ? '' : why)
      retry()
    }
    const showAway = (why: string) => {
      const known = d.known.get(origin) ?? { origin, name: hostName({ origin }) }
      const tunnel = d.tunnels.state(origin)
      const said =
        tunnel === null || tunnel.kind === 'up'
          ? { state: 'away', why }
          : tunnel.kind === 'connecting'
            ? { state: 'connecting', why: '' }
            : { state: tunnel.kind === 'asks' ? 'asks' : tunnel.was ? 'lost' : 'away', why: tunnel.why }
      awayShown = true
      void wc.loadURL(`${FIRST_RUN_ORIGIN}/away.html#${encodeURIComponent(JSON.stringify({ name: known.name, address: addressOf(known), ...said }))}`).catch(() => {})
    }
    pages.set(wc.id, {
      origin,
      shown: () => awayShown,
      away: showAway,
      again: () => {
        if (timer) clearTimeout(timer)
        again()
      },
    })
    const at = (url: string) => {
      if (webOrigin(url) !== origin || /^\/(open|join)(\/|$)/.test(new URL(url).pathname)) return
      want = url
      awayShown = false
      misses = 0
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
    const { id } = wc
    w.on('closed', () => {
      pages.delete(id)
      if (timer) clearTimeout(timer)
    })
  }

  function report(origin: string, r: DaemonReport, page: number): void {
    listen(origin, r.kind !== 'away')
    if (r.kind === 'here') {
      set(origin, { state: 'answering', needs: r.needs, projects: r.projects, protocol: r.protocol })
      const known = d.known.get(origin)
      const name = nameFor(origin, r.computer, d.known.all(), known?.ssh)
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
    trying = new AbortController()
    try {
      return await signIn(origin, link.url, trying.signal)
    } finally {
      trying = null
      busy.delete(origin)
      watch()
    }
  }

  /** The daemon a server's form means, when the app has it. */
  const knownAs = (spec: SshSpec): Known | undefined => d.known.all().find((k) => k.ssh && sameServer(k.ssh, spec))

  /** Connects over SSH: the tunnel, then the sign-in with the link its other end made. Null, or what went wrong. */
  async function connectSsh(spec: SshSpec, ask: Ask, password?: string, installer?: Installer): Promise<Wrong | null> {
    if (busy.size) return { text: 'Something else is still under way. Try again in a moment.' }
    const known = knownAs(spec)
    // Held from here on: a second click finds it.
    busy.add(known?.origin ?? spec.to)
    let origin = known?.origin
    trying = new AbortController()
    const { signal } = trying
    try {
      origin ??= `http://${labelOf(spec.to)}.localhost:${await pickPort(new Set(d.known.all().map((k) => Number(new URL(k.origin).port))))}`
      busy.add(origin)
      const r = await d.tunnels.connect(origin, spec, { link: true, ask, signal, install: known?.install, installer, ...(password === undefined ? {} : { password }) })
      let wrong: Wrong | null = 'text' in r ? r : null
      if (!('text' in r)) {
        const secret = URL.canParse(r.link ?? '') ? new URL(r.link!).hash : ''
        const said = secret.length > 1 ? await signIn(origin, `${origin}/open${secret}`, signal, { ssh: spec, install: r.install }) : `agentloft on ${hostOf(spec.to)} made no link.`
        if (said !== null) wrong = signal.aborted || said === '' ? CANCELLED : { text: said }
      }
      if (wrong && !known) await d.tunnels.stop(origin)
      return wrong
    } finally {
      trying = null
      busy.clear()
      watch()
    }
  }

  /** Gives up the connection being made. */
  function cancel(): void {
    trying?.abort()
  }

  /** The person is there to answer: connects a server the app has, whose sign-in it keeps. */
  async function reconnect(origin: string, ask: Ask, installer?: Installer): Promise<Wrong | null> {
    const known = d.known.get(origin)
    if (!known?.ssh) return { text: 'The app does not have that server any more.' }
    if (busy.size) return { text: 'Something else is still under way. Try again in a moment.' }
    busy.add(origin)
    trying = new AbortController()
    try {
      // An update keeps the sign-in this app has there; an install would need a new one.
      const { ssh } = known
      const update = installer && { ...installer, offer: async (b: Bare, gone: AbortSignal) => (b.old ? installer.offer(b, gone) : saidWrong('missing', ssh)) }
      const r = await d.tunnels.connect(origin, ssh, { link: false, ask, signal: trying.signal, install: known.install, installer: update })
      if ('text' in r) return r
      show(origin, undefined)
      return null
    } finally {
      trying = null
      busy.delete(origin)
      watch()
    }
  }

  /** Brings this app's version to a server, whose windows go on meanwhile. Null, or what went wrong. */
  async function update(origin: string, ask: Ask, installer: Installer): Promise<Wrong | null> {
    if (busy.size) return { text: 'Something else is still under way. Try again in a moment.' }
    busy.add(origin)
    trying = new AbortController()
    try {
      const r = await d.tunnels.update(origin, { ask, signal: trying.signal, installer })
      if ('text' in r) return r
      show(origin, undefined)
      return null
    } finally {
      trying = null
      busy.delete(origin)
      watch()
      d.changed()
    }
  }

  /** The update for a server, while it is connected. */
  const offer = (k: Known): Offer | null => (k.ssh && d.tunnels.isUp(k.origin) ? d.offer(d.tunnels.has(k.origin), k.ssh) : null)

  /** Every known server, for the question whether to update it. */
  const servers = () => d.known.all().flatMap((k) => (k.ssh ? [{ origin: k.origin, window: seen(k.origin).length > 0, up: d.tunnels.isUp(k.origin), offer: offer(k) }] : []))

  /** A tunnel went up or down. */
  function tunnel(origin: string, up: boolean): void {
    listen(origin, true)
    const kind = d.tunnels.state(origin)?.kind
    if (kind === 'lost' || kind === 'asks') away(origin)
    for (const [id, p] of pages) {
      if (p.origin !== origin) continue
      if (up) {
        if (p.shown()) p.again()
      } else if (p.shown() || kind !== 'connecting') {
        // Its page goes: what is typed there is kept as a draft first. The tunnel may be up again by then. One with the only
        // copy of a text stays, and goes on by itself once the tunnel is up.
        const kept = p.shown() ? null : d.leaving(id)
        if (kept) void kept.then((only) => !only && pages.get(id) === p && !d.tunnels.isUp(origin) && p.away(''))
        else p.away('')
      }
    }
    d.changed()
  }

  /** Null, or what went wrong; nothing (`''`) when the person gave it up. */
  async function signIn(origin: string, url: string, signal: AbortSignal, over?: { ssh: SshSpec; install: string }): Promise<string | null> {
    const ssh = over?.ssh
    if (signal.aborted) return ''
    const host = hostName({ origin, ...(ssh ? { ssh } : {}) })
    const kind: Project = { kind: 'project', port: 0, remote: origin, project: null, hidden: true, link: url }
    let timer: ReturnType<typeof setTimeout> | undefined
    if (!(await d.mayGo(of(origin).map((w) => w.rec.window.webContents.id)))) return ''
    // What the old sign-in's pages say does not count, and they would keep its storage in use.
    for (const w of of(origin)) w.rec.window.destroy()
    const w = d.open(kind)
    const answer = new Promise<DaemonReport | { kind: 'failed'; why: string }>((done) => {
      waiting.set(origin, { page: w.webContents.id, tell: (r) => void (r.kind !== 'away' && done(r)) })
      timer = setTimeout(() => done({ kind: 'failed', why: 'It did not sign this app in.' }), CONNECT_MS)
      signal.addEventListener('abort', () => done({ kind: 'failed', why: '' }))
    })
    const r = await answer
    clearTimeout(timer)
    waiting.delete(origin)
    if (r.kind !== 'here') {
      if (!w.isDestroyed()) w.destroy()
      if (signal.aborted) return ''
      if (r.kind === 'linkFailed') return LINK_FAILED[r.reason]
      return r.kind === 'failed' ? `Could not connect to ${host}. ${r.why}` : LINK_FAILED.refused
    }
    kind.hidden = false
    delete kind.link
    const last = w.isDestroyed() ? null : projectOf(w.webContents.getURL())
    await d.known.put({ ...d.known.get(origin), origin, name: nameFor(origin, r.computer, d.known.all(), ssh), ...(last ? { last } : {}), ...over })
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
      if (kind.filled) void fill(w, kind.filled).then(() => delete kind.filled)
    }
    d.changed()
    return null
  }

  /** Forgets a daemon: its page gives up this app's access there, when it can; then the app's storage for it goes. Not when
   * the person goes back to a text there. */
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
    // Saved there while the app still may: the drafts go with its storage. From then on the windows take no keys, for as long
    // as signing out takes.
    const windows = of(origin).map(({ rec: { window: w }, kind }) => ({
      id: w.webContents.id,
      hide: () => !w.isDestroyed() && w.hide(),
      show: () => !w.isDestroyed() && !kind.hidden && w.show(),
    }))
    if (!(await mayGoForGood(windows, (ids, gave) => d.mayGo(ids, true, gave)))) return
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
    await d.tunnels.stop(origin)
    const s = prepare(origin)
    await Promise.all([s.clearStorageData(), s.clearCache(), s.clearAuthCache(), s.closeAllConnections()])
    set(origin, null)
  }

  const row = (k: Known, current: string | undefined): DaemonRow => {
    const s = states.get(k.origin)
    const spoken = !s || s.state !== 'answering' || s.protocol === PROTOCOL_VERSION ? null : s.protocol < PROTOCOL_VERSION ? 'older' : 'newer'
    const version = spoken ?? (s?.state === 'answering' && d.older(d.tunnels.has(k.origin)?.release ?? null) ? 'older' : null)
    const state = d.tunnels.state(k.origin)?.kind === 'asks' ? 'asks' : (s?.state ?? 'away')
    return { id: k.origin, name: k.name, url: addressOf(k), state, needs: s?.needs ?? 0, projects: s?.projects ?? 0, current: k.origin === current, version, update: offer(k) }
  }

  /** Every known server's connection, from the app's start on. */
  function start(): void {
    for (const k of d.known.all()) if (k.ssh) d.tunnels.start(k.origin, k.ssh, k.install)
  }

  return { watchLoad, report, show, watch, start, connect, connectSsh, reconnect, update, servers, cancel, tunnel, forget, seen, rows: (current?: string) => d.known.all().map((k) => row(k, current)) }
}
