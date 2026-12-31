// The desktop app's main process: finds or starts the local daemon, confirms it through the local socket, keeps one
// connection of its own there (no credential), owns the windows, the menu and the system dialogs, and answers the
// bridge. Pages are the daemon's web client, signed in with one-time window tickets.

import electron from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent, Session } from 'electron'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, normalize, sep, extname, resolve } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { CommandId } from '@agentloft/sdk/commands.ts'
import { CLOSE_DAEMON_STOPPED, type Approve, type PageInfo, type ProjectId, type ProjectInfo, type AccessInfo, type NetworkSettings, type Settings, type TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { BROWSER_PARTITION, type AppPage, type DaemonReport, type DaemonRow } from '@agentloft/sdk/bridge.ts'
import { PRESETS } from '@agentloft/sdk/client-settings.ts'
import { appLog, appLogFile } from './app-log.ts'
import { keeper, type Keeper } from './client-settings.ts'
import { ask, confirmWiden, readForDialog, type PluginSeen, type ProjectSeen } from './confirm.ts'
import { binaries, coalesce, connectMain, logFile, paths, run, serviceStatus, start, type Paths, type Step } from './daemon.ts'
import { childEnv, importCommand } from './environment.ts'
import { SKIPPED_LOGIN, onLaunch, plan, remember, remembered, throwaway, withLog, type How } from './first-run.ts'
import { guardDownloads } from './downloads.ts'
import { EVENTS, folderDialog, linkTarget, serve, type FirstRunHandlers, type FolderPurpose, type Handlers, type Sender } from './ipc.ts'
import { template } from './menu.ts'
import { quit as quitFlow, whatStops, within } from './quit.ts'
import { holding, leaving, LOSE_TEXT, mayGo as askToGo, portMover } from './leaving.ts'
import { HERE, knownList, plainName, type KnownList } from './daemons.ts'
import { remotes, type Win } from './remotes.ts'
import { CANCELLED, hostOf, keysIn, parseForm, PLATFORM_NAMES, type Platform, type Question, type SshSpec, type Wrong } from './ssh.ts'
import { tunnels, type Ask, type Installer, type Tunnels } from './tunnels.ts'
import { guardGuest, guardSession, mayAttach } from './pages.ts'
import { installing } from './installing.ts'
import { packages, type Packages } from './packages.ts'
import { follow, placeFor, placeNow, places, type Places } from './places.ts'
import { lastPress } from './presses.ts'
import { openInSystem, reveal } from './shell.ts'
import { nextToAsk, offerFor, older, outdated, replace, UPDATE, type Offer } from './update.ts'
import { updates, type Named } from './updates.ts'
import { localOrigin, makeWindow, onScreen, readSaved, startUrl, windowSaver, permitted, projectOf, requestAllowed, type OwnPage, type Saved, type Unload, type WindowKind } from './windows.ts'

const { app, BrowserWindow: Windows, Menu, dialog, ipcMain, protocol, screen, session } = electron

// An agent's token never reaches main or anything it starts; a packaged app takes no other binaries.
delete process.env.AGENTLOFT_TOKEN
if (electron.app.isPackaged) {
  delete process.env.AGENTLOFT_DAEMON
  delete process.env.AGENTLOFT_ALOFT
  delete process.env.AGENTLOFT_SSH_CONFIG
  delete process.env.AGENTLOFT_PACKAGES
  delete process.env.AGENTLOFT_RELEASES
}
const env = process.env
const mac = process.platform === 'darwin'
/** A throwaway data folder: no login item, nothing remembered, and a port of the daemon's choosing. */
const scratch = throwaway(env)
// Its own profile beside its data: the person's real one (remembered windows, the single-instance lock) stays as it is.
if (scratch) app.setPath('userData', join(resolve(env.AGENTLOFT_DATA_DIR!), 'desktop'))

/** `--port N`: a throwaway daemon's port, passed to a daemon the app starts. */
function portArg(): number | undefined {
  const i = process.argv.indexOf('--port')
  const v = i >= 0 ? process.argv[i + 1] : process.argv.find((a) => a.startsWith('--port='))?.slice(7)
  const n = Number(v)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined
}

app.setName('agentloft')
app.enableSandbox()
if (!mac) {
  app.commandLine.appendSwitch('enable-wayland-ime')
  if (env.AGENTLOFT_X11 === '1') app.commandLine.appendSwitch('ozone-platform', 'x11')
}
protocol.registerSchemesAsPrivileged([{ scheme: 'agentloft-app', privileges: { standard: true, secure: true } }])

const here = __dirname
const log = appLog(appLogFile(logFile(env, mac)))
const PRELOAD = join(here, 'preload.cjs')
/** For a window on another computer's daemon: the smaller bridge. */
const REMOTE_PRELOAD = join(here, 'remote-preload.cjs')
const FIRST_RUN_PRELOAD = join(here, 'first-run-preload.cjs')
const FIRST_RUN_DIR = join(here, 'first-run')
/** Packaged, the release inside the app; else the repo's build unless the variables name others. */
const bins = binaries(env, app.isPackaged ? join(process.resourcesPath, 'agentloft') : resolve(app.getAppPath(), '../target/debug'), app.isPackaged)

let where: Paths | null = null
let main: { client: Client; port: number } | null = null
let model: { projects: ProjectInfo[]; tabs: TabInfo[]; pages: PageInfo[]; settings: Settings | null } = { projects: [], tabs: [], pages: [], settings: null }
/** The app's own settings, read before the first window opens. */
let own: Keeper | null = null
const wins = new Map<number, Win>()
/** The daemons on other computers, read before the first window opens, and their windows. */
let known: KnownList
let far: ReturnType<typeof remotes>
let ssh: Tunnels
let releases: Packages
/** Where each project's window was, read before the first window opens. */
let kept: Places
/** The release this app is, and the systems it has a package for; null for a build that is none. */
let ownRelease: string | null = null
const carried = new Set<Platform>()
/** Whether this computer has a daemon of its own, running or not. */
let installed = false
/** Windows remembered from the last run that wait for the local daemon: kept in what is saved meanwhile. */
let waitingHere: Saved[] = []
/** The pages that save what is typed in them before their window goes. */
const texts = leaving()
/** The pages whose text the person gave up: they go without another question. */
const givenUp = new Set<number>()
/** The questions on show about such a text, one for each window at most. */
const losing = new Map<number, Promise<boolean>>()
/** The port a window's page is on until the one it was sent to has loaded. */
const cameFrom = new Map<number, number>()
/** Set once the app may exit; until then a quit request goes through the quit flow. */
let quitting = false
/** Windows whose page load was refused while the daemon was away; they load again once it is back. */
const refused = new Set<number>()
/** A stop is under way: windows close without being forgotten. */
let stopping = false

const origin = () => (main ? localOrigin(main.port) : null)
const userData = () => app.getPath('userData')

function sender(e: IpcMainInvokeEvent): Sender | null {
  const f = e.senderFrame
  if (!f) return null
  const kind = wins.get(e.sender.id)?.kind
  return { top: f.parent === null, url: f.url, kind: kind?.kind ?? null, remote: kind?.kind === 'project' ? kind.remote : undefined }
}

// ── windows ──

/** Whether a window's page (at `url`) may have this webview: a page of its own project's. A window whose address names
 * no project shows one the client picked, so there any project's. */
function pageMayAttach(url: string, params: Record<string, string>): boolean {
  const project = projectOf(url)
  return mayAttach(params, model.pages.filter((p) => project === null || p.project === project))
}

function open(kind: WindowKind): BrowserWindow {
  // One that signs in is hidden only until it is in.
  if (kind.kind === 'project' && (!kind.hidden || kind.link) && !kind.bounds) Object.assign(kind, lastPlace(kind.remote, kind.project))
  const hold = (e: Unload) =>
    holding(e, () => (givenUp.has(id) ? 1 : dialog.showMessageBoxSync(w, LOSE_TEXT)), () => {
      // The next close asks the page to save again, and a Quit that this stopped is over.
      goes = false
      place.closes(false)
      stay(id)
    })
  const w =
    kind.kind === 'firstRun'
      ? makeWindow(kind, FIRST_RUN_PRELOAD, scratch ? ['--agentloft-throwaway'] : [])
      : makeWindow(kind, kind.remote ? REMOTE_PRELOAD : PRELOAD, [], pageMayAttach, kind.remote ? (made) => far.watchLoad(made, kind) : undefined, hold)
  const id = w.webContents.id
  // First run is over once a project window is there.
  wins.set(id, { window: w, kind, at: Date.now() })
  // The one that connects or updates goes when that is done.
  if (kind.kind === 'project' && !kind.hidden && !underway) closeAppPage()
  if (kind.kind === 'project' && kind.remote) setImmediate(proposeUpdate)
  w.on('focus', () => {
    const r = wins.get(id)
    if (r) r.at = Date.now()
  })
  const place = follow(w, {
    ending: () => quitting || stopping,
    hidden: () => kind.kind === 'project' && kind.hidden === true,
    note: () => notePlace(id),
    save: () => void saveWindows(),
    tell: () => {
      broadcastWindows()
      far.watch()
    },
  })
  w.webContents.on('did-navigate-in-page', place.changed)
  w.webContents.on('did-navigate', () => {
    texts.gone(id)
    // Another page now: nothing said of the one before is about it.
    together.forget(id)
    givenUp.delete(id)
    cameFrom.delete(id)
    place.changed()
  })
  w.webContents.on('render-process-gone', (_e, d) => {
    texts.gone(id)
    together.forget(id)
    log.gone(`the page of window ${id}`, d.reason, d.exitCode)
  })
  w.webContents.on('console-message', (e) => log.said(id, e.message, e.frame?.parent === null))
  /** Its page has been asked: it closes. */
  let goes = false
  let asking = false
  w.on('close', (e) => {
    place.asked()
    // The app's own end has asked every page already.
    if (goes || quitting || stopping || !texts.pages().includes(id)) return place.closes(true)
    e.preventDefault()
    if (asking) return
    asking = true
    void mayGo([id]).then((yes) => {
      asking = false
      goes = yes
      if (yes && !w.isDestroyed()) w.close()
    })
  })
  // The page's title row leaves the window buttons room only while they show: not in full screen.
  w.on('enter-full-screen', () => w.webContents.send(EVENTS.fullScreen, true))
  w.on('leave-full-screen', () => w.webContents.send(EVENTS.fullScreen, false))
  w.on('closed', () => {
    wins.delete(id)
    if (kind.kind === 'firstRun') setImmediate(proposeUpdate)
    together.forget(id)
    texts.gone(id)
    givenUp.delete(id)
    cameFrom.delete(id)
    // On Linux the last window closing ends the app: the windows are remembered as they were, not as none.
    if (!mac && ![...wins.values()].some(visible)) {
      // The hidden pages go with the last window the person sees; then the app ends.
      for (const r of wins.values()) r.window.destroy()
      return
    }
    place.closed()
  })
  return w
}

/** These pages save what is typed in them, and the person says of each that has the only copy of a text whether it may go.
 * False: they go back to one. `drafts`: what the pages stored goes with them. `gave` hears of each page whose text they give
 * up, before the next question. */
async function mayGo(pages: number[], drafts = false, gave?: (id: number) => void): Promise<boolean> {
  const lost = await askToGo(pages, (id) => (givenUp.has(id) ? null : texts.ask(id, drafts)), (id) => {
    const w = wins.get(id)?.window
    if (!w || w.isDestroyed()) return Promise.resolve(true)
    const under = losing.get(id)
    if (under) return under
    if (w.isMinimized()) w.restore()
    // Hidden, since it was to go: the question is about what is in it.
    if (!w.isVisible()) w.show()
    const answer = dialog.showMessageBox(w, LOSE_TEXT).then((r) => r.response === 1).finally(() => losing.delete(id))
    losing.set(id, answer)
    return answer
  }, gave)
  for (const id of lost ?? []) givenUp.add(id)
  // They stay: what is typed there from now on was given up by nobody.
  if (lost === null) for (const id of pages) givenUp.delete(id)
  return lost !== null
}

/** The person keeps the window of a page that would have gone: whatever was ending does not go on. */
function stay(id: number): void {
  quitting = false
  givenUp.clear()
  const r = wins.get(id)
  const port = cameFrom.get(id)
  // Still on the port it was to leave: a click on its project opens another window, on the port agentloft has now.
  if (r?.kind.kind === 'project' && port !== undefined) r.kind.port = port
  cameFrom.delete(id)
  if (!stopping) return
  // The daemon was stopped. The window finds it again once the person has started it.
  stopping = false
  if (!main) lookAgain('none')
}

/** At most this many project windows: a page cannot open windows without end. */
const MAX_WINDOWS = 32

/** A window the person sees, not a page that only reports how its daemon is. */
const visible = (r: Win): boolean => !r.window.isDestroyed() && !(r.kind.kind === 'project' && r.kind.hidden)

/** The project windows; `remote`: the other computer's daemon each is on. */
function projectWindows(): { window: BrowserWindow; project: ProjectId | null; port: number; remote: string | undefined }[] {
  return [...wins.values()]
    .filter((r) => r.kind.kind === 'project' && visible(r))
    .map((r) => ({
      window: r.window,
      project: projectOf(r.window.webContents.getURL()),
      port: r.kind.kind === 'project' ? r.kind.port : 0,
      remote: r.kind.kind === 'project' ? r.kind.remote : undefined,
    }))
}

/** The windows on the asking window's own daemon: another's projects are not its business. */
function windowList(asking: number) {
  const kind = wins.get(asking)?.kind
  const remote = kind?.kind === 'project' ? kind.remote : undefined
  return projectWindows().filter((w) => w.remote === remote).map(({ window, project }) => ({ window: window.id, project, here: window.webContents.id === asking }))
}

function broadcastWindows(): void {
  for (const { window } of projectWindows()) window.webContents.send(EVENTS.windows, windowList(window.webContents.id))
  if (mac) buildMenu()
}

let saver: ReturnType<typeof windowSaver> | null = null

/** Remembers the open windows: soon (many moves are one write), or `now` before the app stops or quits. */
async function saveWindows(now = false): Promise<void> {
  saver ??= windowSaver(join(userData(), 'windows.json'))
  if (stopping && wins.size === 0) return saver.flush()
  const open = [...wins].flatMap(([id]) => savedNow(id) ?? [])
  const list = [...open, ...waitingHere].slice(0, MAX_WINDOWS)
  if (!now) return saver.save(list)
  // The one used last is noted last, so it comes first.
  for (const [id] of [...wins].toSorted(([, a], [, b]) => a.at - b.at)) notePlace(id)
  await Promise.all([saver.flush(list), kept.flush()])
}

/** Writes a save still waiting, and nothing new: the windows as they were last remembered. */
const pendingSave = async (): Promise<void> => void (await Promise.all([saver?.flush(), kept.flush()]))

/** A project window as it is remembered; null for any other. */
function savedNow(id: number): Saved | null {
  const r = wins.get(id)
  if (!r || r.kind.kind !== 'project' || !visible(r)) return null
  const { remote, filled } = r.kind
  return { project: projectOf(r.window.webContents.getURL()), ...placeNow(r.window, filled), ...(remote ? { daemon: remote } : {}) }
}

/** Keeps where this window is as its project's place. */
function notePlace(id: number): void {
  const s = savedNow(id)
  if (s?.bounds && s.project !== null) kept.note({ ...s, project: s.project, bounds: s.bounds })
}

/** Where a new window for this project goes; nothing for the default. One more window on a project does not cover the one
 * that is there. */
function lastPlace(daemon: string | undefined, project: ProjectId | null): Pick<Saved, 'bounds' | 'filled'> {
  const p = placeFor(kept.all(), daemon, project)
  return !p || projectWindows().some((w) => w.remote === daemon && w.project === p.project) ? {} : comesBack(p)
}

async function savedWindows(): Promise<Saved[]> {
  return readSaved(join(userData(), 'windows.json'))
}

/** Brings the project's window forward, else opens one; `another`: always one more ("Open in a new window");
 * `terminal`: the project's tab to show there. False when nothing was shown. */
function openProject(id: ProjectId | null, another = false, terminal?: number): boolean {
  if (!main) return false
  // Only a project agentloft has, and a window on the daemon as it is now (one left from an earlier port is dead).
  if (id !== null && !model.projects.some((p) => p.id === id)) return false
  const found = another ? undefined : projectWindows().find((w) => !w.remote && w.project === id && w.port === main!.port)
  if (found) {
    if (found.window.isMinimized()) found.window.restore()
    found.window.focus()
    if (terminal !== undefined) found.window.webContents.send(EVENTS.show, terminal)
    return true
  }
  if (projectWindows().length >= MAX_WINDOWS) return false
  open({ kind: 'project', project: id, port: main.port, ...(terminal === undefined ? {} : { terminal }) })
  return true
}

/** A window's ask to open a project: one it has just added may not have reached main's model yet, so the daemon is
 * asked before it is refused. A window that cannot open says why: the page shows it. */
async function openAsked(id: ProjectId, another: boolean, terminal?: number): Promise<void> {
  if (!main) throw new Error('agentloft is not connected')
  if (!model.projects.some((p) => p.id === id)) {
    const p = (await main.client.call('state.sync', {})).projects.find((q) => q.id === id)
    if (!p) throw new Error('agentloft has no such project')
    model.projects = [...model.projects.filter((q) => q.id !== id), p]
  }
  if (!openProject(id, another, terminal)) throw new Error(`agentloft opens at most ${MAX_WINDOWS} windows: close one first`)
}

/** A project was closed (D68: a project is its window): its windows close while another window remains; the last one
 * stays, and its page moves on to the next open project. From any window, Settings or `aloft`. */
function projectClosed(id: ProjectId): void {
  const all = projectWindows().filter((w) => !w.remote)
  const on = all.filter((w) => w.project === id)
  if (on.length === 0) return
  const keep = on.length === all.length ? (on.find((w) => w.window.isFocused()) ?? on[0]!) : null
  for (const w of on) if (w !== keep) w.window.close()
  keep?.window.webContents.send(EVENTS.projectClosed, id)
}

function focused(): BrowserWindow | null {
  return Windows.getFocusedWindow() ?? projectWindows()[0]?.window ?? [...wins.values()].find(visible)?.window ?? null
}

/** When each window was last sent a menu command: what the page does with it, opening a window too, is the person's
 * act, though no click or key reached the page. */
const commanded = new Map<number, number>()

function command(id: CommandId): void {
  const w = focused()
  if (!w || wins.get(w.webContents.id)?.kind.kind !== 'project') return
  commanded.set(w.webContents.id, Date.now())
  w.webContents.send(EVENTS.command, id)
}

/** A window may open another only on the person's act: a click or a key in it, or a menu command just sent to it. */
function personAsked(sender: number, active: boolean): boolean {
  return active || Date.now() - (commanded.get(sender) ?? 0) < 2000
}

function buildMenu(): void {
  if (!mac) return Menu.setApplicationMenu(null)
  const mine = own?.now()
  const preset = mine?.preset ?? PRESETS.mac
  const otherPreset = PRESETS.other
  const projects = model.projects.filter((p) => p.open).map((p) => ({ id: p.id, name: p.name }))
  const t = template({ preset, otherPreset, keys: mine?.commandKeys ?? {}, projects, command, openProject, quit: () => void explicitQuit() })
  Menu.setApplicationMenu(Menu.buildFromTemplate(t))
}

// ── the daemon ──

function startDeps(onStep?: (s: Step) => void) {
  return { env, mac, daemon: bins.daemon, aloft: bins.aloft, socket: where!.socket, port: portArg() ?? (scratch ? 0 : undefined), onStep }
}

/** Main's connection is up: keep the state current, and open the windows. It becomes main's only once its state has
 * come: a connection that drops before (the daemon restarting meanwhile) is let go, and main looks again. */
async function connected(m: { client: Client; port: number }, windows: 'restore' | 'none' | 'show'): Promise<void> {
  const c = m.client
  const sync = async () => {
    const s = await c.sync()
    model = { projects: s.projects, tabs: s.tabs, pages: s.pages, settings: s.settings }
    announce(s.access)
    daemonsChanged()
    buildMenu()
  }
  c.on('project.changed', (p) => {
    const was = model.projects.find((q) => q.id === p.id)
    model.projects = [...model.projects.filter((q) => q.id !== p.id), p]
    buildMenu()
    daemonsChanged()
    if (!p.open && was?.open !== false) projectClosed(p.id)
  })
  c.on('project.removed', (p) => {
    model.projects = model.projects.filter((q) => q.id !== p.project)
    daemonsChanged()
  })
  c.on('terminal.changed', (t) => {
    model.tabs = [...model.tabs.filter((u) => u.terminal !== t.terminal), t]
    daemonsChanged()
  })
  c.on('access.changed', announce)
  // The port was changed while it runs: this connection lives on, the windows move. The page that asked for the change
  // gets its answer first.
  const toPort = portMover(
    () => (main?.client === c ? main.port : null),
    () => texts.all(),
    (port) => {
      main!.port = port
      setTimeout(() => moveWindows(), 300)
    },
  )
  c.on('network.changed', (n) => toPort(n.settings.port))
  c.on('browser.changed', ({ page }) => void (model.pages = [...model.pages.filter((p) => p.id !== page.id), page]))
  c.on('browser.closed', ({ page }) => void (model.pages = model.pages.filter((p) => p.id !== page)))
  c.on('settings.changed', (s) => {
    model.settings = s
    buildMenu()
  })
  c.onResync(() => void sync().catch(() => {}))
  // Watched before the state is asked for, so a close at any point is seen.
  void c.closed.then(({ code }) => onMainClosed(c, code))
  try {
    await sync()
  } catch {
    c.close()
    lookAgain(windows)
    return
  }
  main = m
  installed = true
  moveWindows()
  if (windows !== 'none') {
    // Only windows of projects that still exist come back.
    const saved = waitingHere.filter((s) => s.project === null || model.projects.some((p) => p.id === s.project))
    waitingHere = []
    if (saved.length === 0 && (windows === 'show' || projectWindows().length === 0)) open({ kind: 'project', project: null, port: m.port })
    for (const s of saved) if (projectWindows().length < MAX_WINDOWS) open({ kind: 'project', project: s.project, port: m.port, ...comesBack(s) })
  }
  daemonsChanged()
}

/** A remembered place, when some display still has it. */
function inReach(b: Saved['bounds']): Saved['bounds'] {
  return b && onScreen(b, screen.getAllDisplays().map((d) => d.workArea)) ? b : undefined
}

/** A remembered window's place, as a new one takes it. */
function comesBack(s: Saved): Pick<Saved, 'bounds' | 'filled'> {
  const bounds = inReach(s.bounds)
  return { ...(bounds ? { bounds } : {}), ...(s.filled ? { filled: s.filled } : {}) }
}

/** Moves the windows on this computer's daemon to the port it has now. */
function moveWindows(): void {
  const m = main
  if (!m) return
  // Windows opened on an earlier port (a daemon back on another one): the same page on this port. The kind is the one
  // the window's guard holds, so its navigation rule moves with it.
  for (const [id, r] of wins) {
    if (r.kind.kind !== 'project' || r.kind.remote || r.kind.port === m.port || r.window.isDestroyed()) continue
    const was = localOrigin(r.kind.port)
    const url = r.window.webContents.getURL()
    // Moved twice before a page had loaded, it is still on the first.
    if (!cameFrom.has(id)) cameFrom.set(id, r.kind.port)
    r.kind.port = m.port
    refused.delete(id)
    const here = url.startsWith(`${was}/`) ? `${localOrigin(m.port)}${url.slice(was.length)}` : startUrl(r.kind)
    void r.window.loadURL(here).catch(() => {})
  }
  for (const id of refused) {
    const r = wins.get(id)
    if (r && !r.window.isDestroyed()) r.window.webContents.reload()
  }
  refused.clear()
}

function onMainClosed(c: Client, code: number): void {
  if (main?.client !== c) return
  main = null
  daemonsChanged()
  if (code === CLOSE_DAEMON_STOPPED) return void stopped()
  if (quitting) return
  // The daemon restarted or went away: look for it again; the pages reconnect by themselves.
  lookAgain('none')
}

let looking = 0
/** Looks for the daemon again, every second, until main has a connection; `windows`: what to open once it has. Asked
 * again, only the last one goes on. */
function lookAgain(windows: 'restore' | 'none' | 'show', everyMs = 1000): void {
  const mine = ++looking
  const again = async () => {
    if (mine !== looking || quitting || stopping || main || !where) return
    const m = await connectMain(where.socket)
    if (m) await connected(m, windows).catch(() => {})
    else setTimeout(() => void again(), everyMs)
  }
  setTimeout(() => void again(), 500)
}

/** After a stop, whoever asked: the windows are remembered and closed; nothing starts by itself. On Linux the app
 * ends; on macOS it stays in the Dock, and a click on it starts agentloft again. */
function stopped(): void {
  // Quit stopped it: that has asked every page, and goes on to the app's end.
  if (stopping) return
  // Windows on other computers go on: only this computer's close, and it is looked for in case it is started again.
  if (!quitting && projectWindows().some((w) => w.remote)) {
    for (const w of projectWindows()) if (!w.remote) w.window.close()
    return lookAgain('none', 5000)
  }
  stopping = true
  // The daemon is gone, so the pages can only keep drafts, and the bridge takes no answer from them any more: a moment
  // is all they need.
  void Promise.all([saveWindows(true), within(texts.all(), 500)]).finally(() => {
    for (const r of wins.values()) if (!visible(r) && !r.window.isDestroyed()) r.window.destroy()
    // Not `app.exit`: a page with the only copy of a text still has its say.
    if (mac) for (const r of wins.values()) r.window.close()
    else {
      quitting = true
      app.quit()
    }
  })
}

async function boot(): Promise<void> {
  stopping = false
  const saved = (await savedWindows()).slice(0, MAX_WINDOWS)
  waitingHere = saved.filter((s) => !s.daemon)
  far.start()
  // Each on its own daemon; one that does not answer says so in its window. None waits for this computer's.
  for (const s of saved)
    if (s.daemon && known.get(s.daemon)) open({ kind: 'project', project: s.project, port: 0, remote: s.daemon, ...comesBack(s) })
  booted = false
  try {
    await bootHere()
  } finally {
    booted = true
  }
  far.watch()
  proposeUpdate()
}

/** No daemon here: the first start asks where agentloft runs, unless the app has another computer's already. */
function noneHere(windows: 'restore' | 'show'): void {
  installed = false
  if (windows === 'show') return appPage('install')
  waitingHere = []
  const [first] = known.all()
  if (!first) return void open({ kind: 'firstRun' })
  if (projectWindows().length === 0) far.show(first.origin, undefined)
  // One started by hand meanwhile is found.
  if (where) lookAgain('none', 5000)
}

type Main = NonNullable<Awaited<ReturnType<typeof connectMain>>>

/** The daemon that runs, or the app's own newer one in its place, once the person says so. */
async function upToDate(m: Main, socket: string): Promise<Main> {
  if (!outdated(ownRelease, m.release) || !(await ask(dialog, null, UPDATE, mac))) return m
  const wrong = await replace(m.client, scratch ? null : await serviceStatus(bins.aloft, env), { ...startDeps(), run })
  if (wrong !== null) await dialog.showMessageBox({ type: 'error', message: 'agentloft was not updated', detail: wrong })
  // The new one, or the earlier one that runs again.
  return (await connectMain(socket)) ?? m
}

/** Finds or starts this computer's daemon; `show`: the person asked for a window on it. */
async function bootHere(windows: 'restore' | 'show' = 'restore'): Promise<void> {
  const p = await paths(bins.daemon, env)
  if (typeof p === 'string') return noneHere(windows)
  where = p
  const m = await connectMain(p.socket)
  if (m) return connected(await upToDate(m, p.socket), windows)
  const how = onLaunch(scratch ? null : await serviceStatus(bins.aloft, env), await remembered(userData()), scratch)
  if (how === 'ask') return noneHere(windows)
  installed = true
  const r = await start(how, startDeps())
  const up = 'port' in r ? await connectMain(p.socket) : null
  if (up) await connected(up, windows)
  else if (windows === 'show' || projectWindows().length === 0) appPage('install')
}

// ── the daemons ──

/** The app's own window: the first start, Connect, Install, the list of daemons. One at a time. */
function appPage(page: OwnPage): void {
  const r = [...wins.values()].find((w) => w.kind.kind === 'firstRun' && !w.window.isDestroyed())
  if (!r) return void open({ kind: 'firstRun', page })
  // It is connecting, and may show a question of `ssh`'s: nothing takes that away.
  if (underway) {
    if (r.window.isMinimized()) r.window.restore()
    return r.window.focus()
  }
  if (r.kind.kind === 'firstRun') r.kind.page = page
  // Asked for again, it starts over: the same address alone would change nothing.
  if (r.window.webContents.getURL() === startUrl(r.kind)) r.window.webContents.reload()
  else void r.window.loadURL(startUrl(r.kind)).catch(() => {})
  if (r.window.isMinimized()) r.window.restore()
  r.window.focus()
}

function closeAppPage(): void {
  for (const r of wins.values()) if (r.kind.kind === 'firstRun' && !r.window.isDestroyed()) r.window.close()
}

/** The list of daemons as a window shows it: this computer's, then the others'. */
function daemonRows(asking: number): DaemonRow[] {
  const kind = wins.get(asking)?.kind
  const project = kind?.kind === 'project'
  const needs = model.tabs.filter((t) => t.agent?.status === 'needsYou' && (t.state.kind === 'running' || t.state.kind === 'resuming')).length
  const mine: DaemonRow = {
    id: HERE,
    name: mac ? 'This Mac' : 'This computer',
    url: origin() ?? '',
    state: main ? 'answering' : installed ? 'away' : 'none',
    needs: main ? needs : 0,
    projects: main ? model.projects.filter((p) => p.open).length : 0,
    current: project && !kind.remote,
    version: null,
  }
  return [mine, ...far.rows(project ? kind.remote : undefined)]
}

let telling: ReturnType<typeof setTimeout> | null = null
/** Tells every window, soon: a busy agent changes its tab many times. */
function daemonsChanged(): void {
  telling ??= setTimeout(() => {
    telling = null
    for (const [id, r] of wins) if (visible(r)) r.window.webContents.send(r.kind.kind === 'firstRun' ? EVENTS.appDaemons : EVENTS.daemons, daemonRows(id))
  }, 200)
}

/** This computer's own daemon has been found or started, with what the app asks about it. */
let booted = false
/** The servers the app has asked about in this run. Not kept: the next start is when this computer's own is asked about
 * again too. */
const proposed = new Set<string>()

/** Asks about the next server that runs an older version, if the person has a window on one. Later is until the app is
 * started again. */
function proposeUpdate(): void {
  const busy = !booted || quitting || stopping || underway || [...wins.values()].some((r) => r.kind.kind === 'firstRun')
  const on = nextToAsk(far.servers(), proposed, busy)
  if (on) askUpdate(on)
}

/** Shows the question whether to update a server, on the app's page. */
function askUpdate(on: string): void {
  // What is under way there goes on.
  if (!underway) {
    updating = on
    proposed.add(on)
  }
  appPage('update')
}

/** The same, asked for by hand in a list of daemons. */
function updateDaemon(id: string): void {
  if (!far.servers().some((s) => s.origin === id && s.offer)) throw new Error('this app has no update for that daemon')
  askUpdate(id)
}

async function openDaemon(id: string): Promise<void> {
  if (id !== HERE) {
    if (!known.get(id)) throw new Error('the app does not have that daemon')
    if (projectWindows().length >= MAX_WINDOWS && far.seen(id).length === 0) throw new Error(`agentloft opens at most ${MAX_WINDOWS} windows: close one first`)
    return far.show(id, undefined)
  }
  const mine = [...wins.values()].filter((r) => visible(r) && r.kind.kind === 'project' && !r.kind.remote).toSorted((a, b) => b.at - a.at)[0]
  if (mine) {
    if (mine.window.isMinimized()) mine.window.restore()
    return mine.window.focus()
  }
  if (main) return void openProject(null)
  if (!installed) return appPage('install')
  await bootHere('show')
}

/** Forgets another computer's daemon, once the person says so in the system's dialog. */
async function forgetDaemon(e: IpcMainInvokeEvent, id: string): Promise<void> {
  const d = known.get(id)
  if (!d) return
  const yes = await ask(dialog, Windows.fromWebContents(e.sender), {
    message: `Remove ${d.name} from this app?`,
    detail: `This app may then no longer connect to ${d.ssh ? d.ssh.to : d.origin}. Its projects and agents go on. Text you typed in its files and did not save is deleted here. To come back ${d.ssh ? 'you connect again' : 'you need a new link from there'}.`,
    yes: 'Remove',
    no: 'Cancel',
  }, mac)
  if (!yes) return
  // Something stays on show when its windows were the only ones: on Linux the app would end with them.
  if (![...wins.values()].some((r) => visible(r) && !(r.kind.kind === 'project' && r.kind.remote === id))) {
    if (main) openProject(null)
    else appPage('daemons')
  }
  await far.forget(id)
  // Not when the person went back to a text there.
  if (!known.get(id)) kept.forget(id)
}

/** New clients the system's notification was shown for, in this run. */
const announced = new Set<string>()
const notified = new Map<string, number>()
const MAX_NOTIFIED = 5

/** A client that signed in with a link: the system says so when no window of that daemon is in front, where it shows. */
function newClient(daemon: string | undefined, computer: string, client: { id: string; name: string }): void {
  const key = `${daemon ?? HERE} ${client.id}`
  if (announced.has(key)) return
  announced.add(key)
  // Another computer's page names its clients itself: it gets a few notifications, not a flood.
  if (daemon) {
    const shown = (notified.get(daemon) ?? 0) + 1
    notified.set(daemon, shown)
    if (shown > MAX_NOTIFIED) return
  }
  if (scratch || !electron.Notification.isSupported() || projectWindows().some((w) => w.remote === daemon && w.window.isFocused())) return
  const n = new electron.Notification({ title: `New client: ${client.name}`, body: `It may now connect to ${computer}${daemon ? ` (${known.get(daemon)?.ssh?.to ?? new URL(daemon).host})` : ''}, as you.` })
  n.on('click', () => void openDaemon(daemon ?? HERE).catch(() => {}))
  n.show()
}

function announce(access: AccessInfo | null): void {
  for (const d of access?.devices ?? []) if (d.announced) newClient(undefined, mac ? 'this Mac' : 'this computer', { id: d.id, name: plainName(d.name, 'A browser') })
}

// ── the bridge ──

/** Asks `aloft service status` once for all the windows asking at the same moment. */
const loginStatus = coalesce(async (): Promise<'on' | 'off' | 'foreign'> => {
  const s = await serviceStatus(bins.aloft, env)
  return s?.file === 'ours' ? 'on' : s?.file === 'foreign' ? 'foreign' : 'off'
})

async function loginItem(): Promise<'on' | 'off' | 'foreign'> {
  // The login item belongs to the real data folder: a throwaway run neither shows nor changes it (Settings hides it).
  if (scratch) throw new Error('no login item for a throwaway data folder')
  return loginStatus()
}

/** D2: the system's confirmation, in words from main's own model, then the approval the daemon mints for it. */
async function widen(e: IpcMainInvokeEvent, what: Approve): Promise<string | null> {
  let exact = what
  // The words come from main's own model: the project's name and its tabs' titles, never the page's.
  // What main cannot read is a failure the window shows; null is only the person's no.
  let seen: ProjectSeen | null = null
  if (what.kind === 'invite' || what.kind === 'folder') {
    const p = await readForDialog('the project', () => model.projects.find((q) => q.id === what.project) ?? null)
    const tabs = model.tabs.filter((t) => t.project === p.id).map((t) => ({ terminal: t.terminal, title: t.title }))
    seen = { name: p.name, tabs }
  }
  let plugin: PluginSeen | null = null
  if (what.kind === 'install' || what.kind === 'settingsGrant' || what.kind === 'visibility')
    plugin = await readForDialog(what.kind === 'install' ? 'what this plugin asks for' : 'the plugin', () => pluginSeen(what))
  let network: NetworkSettings | null = null
  if (what.kind === 'network') {
    const { settings } = what
    // The daemon's own reading of them, which is what it approves and keeps.
    const kept = await readForDialog('the network settings', async () => {
      if (!main) return null
      const now = (await main.client.call('network.get', {})).settings
      const checked = await main.client.call('network.check', { settings })
      return checked.problems.length ? null : { now, next: checked.settings }
    })
    network = kept.now
    exact = { ...what, settings: kept.next }
  }
  const w = Windows.fromWebContents(e.sender)
  if (!(await confirmWiden(dialog, w, exact, seen, mac, plugin, network))) return null
  if (!main) throw new Error('agentloft is not connected')
  return (await main.client.call('access.approve', { what: exact })).approval
}

/** What the daemon says about a plugin approval: the stage, the plugin's name, what a setting allows. */
async function pluginSeen(what: Extract<Approve, { kind: 'install' | 'settingsGrant' | 'visibility' }>): Promise<PluginSeen | null> {
  if (!main) return null
  const c = main.client
  if (what.kind === 'install') {
    const staged = await c.call('plugin.staged', { stage: what.stage })
    if (what.enableIn === undefined) return { staged }
    // The project it turns on in, by the name main holds: one it does not know is not asked about.
    const project = model.projects.find((p) => p.id === what.enableIn)?.name
    return project === undefined ? null : { staged, project }
  }
  const info = (await c.call('plugin.list', {})).plugins.find((p) => p.id === what.plugin)
  if (!info) return null
  const project = what.project === undefined ? undefined : model.projects.find((p) => p.id === what.project)?.name
  if (what.project !== undefined && project === undefined) return null
  const seen: PluginSeen = { name: info.name, ...(project !== undefined ? { project } : {}) }
  if (what.kind === 'visibility') return seen
  const { permission } = await c.call('plugin.settings.grant', {
    plugin: what.plugin,
    ...(what.project !== undefined ? { project: what.project } : {}),
    key: what.key,
    value: what.value,
    preview: true,
  })
  return { ...seen, permission }
}

/** Windows with a confirmation open: one at a time each, so a page cannot stack them. */
const confirming = new Set<number>()

/** Asks `question`, unless this window has a question open already: then null. */
async function oneAtATime<T>(e: IpcMainInvokeEvent, question: () => Promise<T>): Promise<T | null> {
  if (!main) throw new Error('agentloft is not connected')
  if (confirming.has(e.sender.id)) return null
  confirming.add(e.sender.id)
  try {
    return await question()
  } finally {
    confirming.delete(e.sender.id)
  }
}

function localShell(): NonNullable<typeof main>['client'] {
  if (!main) throw new Error('agentloft is not connected')
  return main.client
}

/** "Update all": one question for its plugins, and each window's yes (ADR 0081). */
const together = updates({
  staged: (stage) => localShell().call('plugin.staged', { stage }),
  approve: async (what) => (await localShell().call('access.approve', { what })).approval,
})

/** The other computer's daemon the asking window is on. */
function remoteOf(e: IpcMainInvokeEvent): string | undefined {
  const kind = wins.get(e.sender.id)?.kind
  return kind?.kind === 'project' ? kind.remote : undefined
}

function showFar(origin: string, id: ProjectId, o: { another?: boolean; terminal?: number | undefined }): void {
  if (projectWindows().length >= MAX_WINDOWS) throw new Error(`agentloft opens at most ${MAX_WINDOWS} windows: close one first`)
  far.show(origin, id, { ...(o.another ? { another: true } : {}), ...(o.terminal === undefined ? {} : { terminal: o.terminal }) })
}

const byHand = (e: IpcMainInvokeEvent, active: boolean): void => {
  if (!personAsked(e.sender.id, active)) throw new Error('that takes a click or a key')
}

/** Where a file of this computer's own daemon is, for the person's click in one of its windows. The daemon says it, and
 * only to the app: a page names a project and a path in it, never a place on the disk. */
async function located(e: IpcMainInvokeEvent, project: ProjectId, path: string, active: boolean, folder = false) {
  if (remoteOf(e)) throw new Error('that is another computer’s file')
  byHand(e, active)
  if (!main) throw new Error('agentloft is not connected')
  return main.client.call('files.locate', { project, path, ...(folder ? { folder } : {}) })
}

const handlers: Handlers = {
  daemons: async (e) => daemonRows(e.sender.id),
  openDaemon: async (e, ...[id, active]: [string, boolean]) => {
    byHand(e, active)
    await openDaemon(id)
  },
  forgetDaemon: async (e, ...[id, active]: [string, boolean]) => {
    byHand(e, active)
    await forgetDaemon(e, id)
  },
  updateDaemon: async (e, ...[id, active]: [string, boolean]) => {
    byHand(e, active)
    updateDaemon(id)
  },
  appPage: async (e, ...[page, active]: [AppPage, boolean]) => {
    byHand(e, active)
    if (page === 'reconnect') {
      const on = remoteOf(e)
      if (!on || !known.get(on)?.ssh) throw new Error('this window is not over SSH')
      if (!underway) reconnecting = on
    }
    appPage(page)
  },
  savesText: async (e) => texts.keeps(e.sender),
  textSaved: async (e, ...[only]: [boolean]) => texts.saved(e.sender.id, only),
  report: async (e, ...[r]: [DaemonReport]) => {
    const on = remoteOf(e)
    if (on) far.report(on, r, e.sender.id)
  },
  clientSettings: async () => own?.now() ?? null,
  setClientSettings: async (e, ...[change, active]: [Record<string, unknown>, boolean]) => {
    // They are every window's: another computer's page changes them only for the person, or gives an app without any its
    // first.
    if (remoteOf(e) && own!.now()) byHand(e, active)
    const next = await own!.set(change)
    for (const { window } of projectWindows()) window.webContents.send(EVENTS.clientSettings, next)
    buildMenu()
  },
  ticket: async () => {
    if (!main) throw new Error('not connected')
    return (await main.client.call('access.windowTicket', {})).ticket
  },
  confirmWiden: (e, ...[what]: [Parameters<typeof confirmWiden>[2]]) => oneAtATime(e, () => widen(e, what)),
  seeUpdate: (e, ...[stage]: [string]) => together.see(e.sender.id, stage),
  confirmUpdates: async (e, ...[named]: [Named[]]) =>
    (await oneAtATime(e, () => together.ask(e.sender.id, named, (words) => ask(dialog, Windows.fromWebContents(e.sender), { ...words, yes: 'Allow', no: 'Don’t Allow' }, mac)))) ?? false,
  approveUpdate: (e, ...[named]: [Named]) => together.approve(e.sender.id, named),
  openProject: async (e, ...[id, active, terminal]: [ProjectId, boolean, number | null]) => {
    if (!personAsked(e.sender.id, active)) throw new Error('a window opens only on a click or a key')
    const on = remoteOf(e)
    if (on) return showFar(on, id, { terminal: terminal ?? undefined })
    await openAsked(id, false, terminal ?? undefined)
  },
  openWindow: async (e, ...[id, active]: [ProjectId, boolean]) => {
    if (!personAsked(e.sender.id, active)) throw new Error('a window opens only on a click or a key')
    const on = remoteOf(e)
    if (on) return showFar(on, id, { another: true })
    await openAsked(id, true)
  },
  // The preload sends it only during a click (navigator.userActivation); the URL was checked with the arguments.
  openLink: async (_e, ...[url]: [string]) => {
    const target = linkTarget(url)
    if (target) await electron.shell.openExternal(target)
  },
  openInSystem: async (e, ...[project, path, active]: [ProjectId, string, boolean]) => {
    await openInSystem(electron.shell, await located(e, project, path, active), mac)
  },
  reveal: async (e, ...[project, path, active]: [ProjectId, string, boolean]) => {
    await reveal(electron.shell, await located(e, project, path, active, true))
  },
  windows: async (e) => windowList(e.sender.id),
  // The system's folder picker, for adding a plugin or opening a project: only on a click or a key, one at a time per
  // window.
  chooseFolder: async (e, ...[active, purpose]: [boolean, FolderPurpose]) => {
    if (!personAsked(e.sender.id, active)) throw new Error('the folder picker opens only on a click or a key')
    const w = Windows.fromWebContents(e.sender)
    const opts = { ...folderDialog(purpose), properties: ['openDirectory' as const] }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  quit: async (e, ...[active]: [boolean]) => {
    if (remoteOf(e)) byHand(e, active)
    void explicitQuit()
  },
  lastPress: async (e) => lastPress(e.sender),
  fullScreen: async (e) => Windows.fromWebContents(e.sender)?.isFullScreen() ?? false,
  loginItem: async () => loginItem(),
  setLoginItem: async (e, ...[on]: [boolean]) => {
    if (scratch) throw new Error('no login item for a throwaway data folder')
    if (on) {
      const where = mac ? 'a login item (a launchd agent)' : 'a systemd user service'
      const yes = await ask(dialog, Windows.fromWebContents(e.sender), {
        message: 'Start agentloft when you log in?',
        detail: `Adds ${where}, so your sessions are there whenever you open the app. Remove it any time here.`,
        yes: 'Start at login',
        no: 'Cancel',
      }, mac)
      if (!yes) return 'denied'
      const imp = mac ? null : importCommand(env)
      if (imp) await run(imp.program, imp.args, imp.env)
      await run(bins.aloft, ['service', 'install', ...(env.AGENTLOFT_DAEMON ? ['--daemon', bins.daemon] : [])], childEnv(env))
    } else {
      // Off never stops the running daemon: it takes effect at the next login.
      await run(bins.aloft, ['service', 'uninstall'], childEnv(env))
    }
    return loginItem()
  },
}

async function firstRunStart(e: IpcMainInvokeEvent, ...[how]: [How]): Promise<void> {
  const progress = (p: { step: string; state: string; text?: string }) => {
    if (!e.sender.isDestroyed()) e.sender.send(EVENTS.progress, p)
  }
  if (!where) {
    const p = await paths(bins.daemon, env)
    if (typeof p === 'string') return progress({ step: 'start', state: 'failed', text: p })
    where = p
  }
  const p = plan(how, scratch)
  const service = p.start === 'service'
  if (p.skipLogin) progress({ step: 'login', state: 'skipped', text: SKIPPED_LOGIN })
  let last: Step['step'] = service ? 'login' : 'start'
  const r = await start(p.start, startDeps((s) => {
    last = s.step
    if (s.state !== 'failed') progress(s)
  }))
  if ('failed' in r) return progress({ step: last, state: 'failed', text: await withLog(r.failed, logFile(env, mac), mac, service) })
  if (p.remember) await remember(userData(), 'app')
  progress({ step: 'signin', state: 'busy' })
  const m = await connectMain(where.socket)
  if (!m) return progress({ step: 'signin', state: 'failed', text: 'agentloft started but did not let the app in' })
  progress({ step: 'signin', state: 'done' })
  // The first-run window goes when a project window opens (open), not here: a daemon gone before its state leaves
  // main looking again, and closing the last window now would end the app.
  await connected(m, 'show')
}

// ── over SSH ──

/** The server the app's page connects again. */
let reconnecting: string | null = null
/** The server the app's page asks about, or updates. */
let updating: string | null = null
/** The app's page is making a connection. */
let underway = false
/** What `ssh` asks now, and who waits for the answer. One at a time: one connection is made at a time. */
let question: { id: number; answer: (value: string | null) => void } | null = null
let questions = 0

/** Shows `ssh`'s question on the app's page; without that page nobody answers. */
const askThere: Ask = (q: Question, again, gone) =>
  new Promise((done) => {
    const page = [...wins.values()].find((w) => w.kind.kind === 'firstRun' && !w.window.isDestroyed())?.window
    if (!page || gone.aborted) return done(null)
    const id = ++questions
    const end = (value: string | null) => {
      if (question?.id !== id) return
      question = null
      gone.removeEventListener('abort', none)
      page.off('closed', none)
      if (!page.isDestroyed()) page.webContents.send(EVENTS.question, null)
      done(value)
    }
    const none = () => end(null)
    question?.answer(null)
    question = { id, answer: end }
    gone.addEventListener('abort', none)
    page.on('closed', none)
    page.webContents.send(EVENTS.question, { id, q, again })
    page.focus()
  })

/** Runs one connection from the app's page: the page closed gives it up, and once it is there the page goes. */
async function connecting(e: IpcMainInvokeEvent, spec: SshSpec, run: (i: Installer) => Promise<Wrong | null>, update?: Offer): Promise<Wrong | null> {
  const page = Windows.fromWebContents(e.sender)
  // The page closed or loaded anew: nobody is there for it any more.
  const wc = page?.webContents
  page?.once('closed', cancelConnect)
  wc?.once('did-navigate', cancelConnect)
  underway = true
  const there = installing({
    spec,
    ask: askThere,
    packages: releases,
    own: ownRelease,
    ...(update ? { update } : {}),
    tell: (p) => {
      if (!e.sender.isDestroyed()) e.sender.send(EVENTS.installing, p)
    },
  })
  try {
    const { wrong, stay } = there.end(await run(there.installer))
    if (wrong === null) {
      page?.off('closed', cancelConnect)
      if (stay && page && !page.isDestroyed()) page.focus()
      else closeAppPage()
      broadcastWindows()
      void saveWindows()
    }
    return wrong
  } finally {
    underway = false
    page?.off('closed', cancelConnect)
    if (page && !page.isDestroyed()) wc?.off('did-navigate', cancelConnect)
  }
}

function cancelConnect(): void {
  question?.answer(null)
  far.cancel()
}

const firstRun: FirstRunHandlers = {
  connectSsh: async (e, ...[form]: [{ to: string; port: string; auth: string; key: string; password: string }]) => {
    const spec: SshSpec | Wrong = parseForm(form)
    if ('text' in spec) return spec
    if (spec.auth === 'pass' && form.password === '') return { text: 'Type the password.', field: 'pass' }
    return connecting(e, spec, (i) => far.connectSsh(spec, askThere, spec.auth === 'pass' ? form.password : undefined, i))
  },
  reconnecting: async () => (reconnecting && known.get(reconnecting)?.ssh) || null,
  reconnect: async (e) => {
    const on = reconnecting
    const spec = on && known.get(on)?.ssh
    return on && spec ? connecting(e, spec, (i) => far.reconnect(on, askThere, i)) : { text: 'No window asked for it.' }
  },
  updating: async () => {
    const to = updating && known.get(updating)?.ssh?.to
    return to ? hostOf(to) : null
  },
  update: async (e) => {
    const on = updating
    const spec = on && known.get(on)?.ssh
    const offer = far.servers().find((s) => s.origin === on)?.offer
    if (!on || !spec || !offer) return { text: 'It has this app’s version by now, or is not connected.' }
    return connecting(e, spec, async (i) => {
      const yes = await askThere({ kind: 'install', host: hostOf(spec.to), old: true, works: true, ...offer }, false, new AbortController().signal)
      return yes === null ? CANCELLED : far.update(on, askThere, i)
    }, offer)
  },
  cancelConnect: async () => cancelConnect(),
  answer: async (_e, ...[id, value]: [number, string | null]) => {
    if (question?.id === id) question.answer(value)
  },
  keys: async () => keysIn(await readdir(join(homedir(), '.ssh')).catch(() => [])),
  chooseKey: async (e) => {
    const w = Windows.fromWebContents(e.sender)
    const opts = { title: 'Choose a key file', buttonLabel: 'Choose', defaultPath: join(homedir(), '.ssh'), properties: ['openFile' as const, 'showHiddenFiles' as const] }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  start: firstRunStart,
  connect: async (_e, ...[link]: [string]) => {
    const wrong = await far.connect(link)
    if (wrong === null) {
      closeAppPage()
      broadcastWindows()
      void saveWindows()
    }
    return wrong
  },
  daemons: handlers.daemons,
  openDaemon: async (e, ...[id, active]: [string, boolean]) => {
    byHand(e, active)
    await openDaemon(id)
    if (projectWindows().length > 0) closeAppPage()
  },
  forgetDaemon: handlers.forgetDaemon,
  updateDaemon: handlers.updateDaemon,
  close: async (e) => Windows.fromWebContents(e.sender)?.close(),
}

// ── quit ──

async function explicitQuit(): Promise<void> {
  const name = (id: string) => model.projects.find((p) => p.id === id)?.name ?? id
  await quitFlow({
    setting: () => (main ? (model.settings?.whenAppQuits ?? 'keep') : 'keep'),
    lines: () => whatStops(model.tabs, name),
    ask: (words) => ask(dialog, focused(), words, mac),
    save: () => mayGo(texts.pages()),
    stop: async () => {
      const m = main
      if (!m) return
      stopping = true
      await saveWindows(true)
      // One deadline over the request and the wait: a daemon that hangs does not hang Quit.
      await within((async () => {
        await m.client.call('daemon.stop', {}).catch(() => {})
        await m.client.closed
      })(), 10_000)
    },
    exit: () => {
      quitting = true
      void saveWindows(true).finally(() => app.quit())
    },
  })
}

// ── start ──

/** The app's own files, at its private scheme, for the pages of a session. */
function serveApp(s: Session): void {
  s.protocol.handle('agentloft-app', async (req) => {
    const u = new URL(req.url)
    const rel = normalize(decodeURIComponent(u.pathname)).replace(/^[/\\]+/, '')
    const file = join(FIRST_RUN_DIR, rel)
    if (u.host !== 'first-run' || !file.startsWith(FIRST_RUN_DIR + sep)) return new Response('', { status: 404 })
    const body = await readFile(file).catch(() => null)
    if (!body) return new Response('', { status: 404 })
    const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' }[extname(file)]
    return new Response(body, {
      headers: {
        'content-type': type ?? 'application/octet-stream',
        'content-security-policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    })
  })
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on('child-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit') log.gone(d.type, d.reason, d.exitCode)
  })
  app.on('second-instance', () => focused()?.focus())

  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') return guardGuest(wc, (url) => void electron.shell.openExternal(url).catch(() => {}))
    // Its window's own guard lets a page of the Browser through (`windows.ts`).
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  })

  // Never the first certificate the system has: a page that asks for one gets none.
  app.on('select-client-certificate', (e, _wc, _url, _list, cb) => {
    e.preventDefault()
    cb()
  })

  app.on('before-quit', (e) => {
    if (quitting) return
    e.preventDefault()
    void explicitQuit()
  })

  // Closing windows stops nothing. On Linux closing the last one ends the app, never with "stop".
  app.on('window-all-closed', () => {
    if (mac || (stopping && quitting)) return
    quitting = true
    void pendingSave().finally(() => app.quit())
  })

  app.on('activate', () => {
    if ([...wins.values()].some(visible)) return
    if (main) openProject(null)
    else if (!installed && known.all()[0]) far.show(known.all()[0]!.origin, undefined)
    else void boot()
  })

  void app.whenReady().then(async () => {
    own = await keeper(userData(), mac)
    known = await knownList(userData())
    kept = await places(userData())
    releases = packages({
      carried: env.AGENTLOFT_PACKAGES || (app.isPackaged ? join(process.resourcesPath, 'packages') : resolve(app.getAppPath(), '../target/dist')),
      cache: join(userData(), 'packages'),
      from: env.AGENTLOFT_RELEASES || `https://github.com/BronOS/agentloft/releases/download/v${app.getVersion()}`,
      // The system's proxy settings count, as in any browser. A session of its own, in memory: the windows' one lets no
      // request out but to the daemon.
      fetch: (url, init) => session.fromPartition('packages').fetch(url, init),
    })
    ownRelease = await readFile(join(dirname(bins.daemon), 'VERSION'), 'utf8').then((v) => v.trim(), () => null)
    for (const p of Object.keys(PLATFORM_NAMES) as Platform[]) if (await releases.has(p)) carried.add(p)
    ssh = tunnels({
      ssh: 'ssh',
      aloft: bins.aloft,
      env: childEnv(env),
      config: env.AGENTLOFT_SSH_CONFIG,
      changed: (on, up) => {
        far.tunnel(on, up)
        if (up) proposeUpdate()
      },
    })
    electron.powerMonitor.on('resume', () => ssh.hurry())
    app.on('will-quit', () => ssh.stopAll())
    const saving = {
      folder: () => app.getPath('downloads'),
      say: (w: BrowserWindow, message: string, detail: string) => dialog.showMessageBox(w, { type: 'info', message, detail, buttons: ['OK'], normalizeAccessKeys: false }),
    }
    far = remotes({
      known,
      tunnels: ssh,
      wins: () => wins.values(),
      open,
      saving,
      localPort: () => main?.port ?? null,
      serveApp,
      leaving: (page) => texts.ask(page),
      mayGo,
      offer: (has, spec) => offerFor(ownRelease, has, spec, carried),
      older: (release) => older(ownRelease, release),
      changed: daemonsChanged,
      newClient: (daemon, computer, client) => newClient(daemon, computer, client),
    })
    const s = session.defaultSession
    // Only the daemon's own pages may use the clipboard; nothing may use anything else.
    s.setPermissionRequestHandler((_wc, permission, cb, details) => cb(permitted(permission, details.requestingUrl, origin())))
    s.setPermissionCheckHandler((_wc, permission, requestingOrigin) => permitted(permission, requestingOrigin, origin()))
    s.setDevicePermissionHandler(() => false)
    // While the daemon is not confirmed its port is anyone's: nothing loads, and no WebSocket opens, until it is.
    s.webRequest.onBeforeRequest((details, cb) => {
      const ok = requestAllowed(details.url, origin())
      if (!ok && details.resourceType === 'mainFrame' && details.webContentsId !== undefined) refused.add(details.webContentsId)
      cb({ cancel: !ok })
    })
    guardDownloads(s, {
      origin,
      window: (wc) => {
        const rec = wins.get(wc.id)
        return rec?.kind.kind === 'project' && rec.kind.remote === undefined && !rec.kind.hidden ? rec.window : null
      },
      elsewhere: false,
      ...saving,
    })

    guardSession(session.fromPartition(BROWSER_PARTITION), () => main?.port ?? null)

    serveApp(s)

    serve(ipcMain, sender, origin, handlers, firstRun)
    buildMenu()
    await boot()
  })
}
