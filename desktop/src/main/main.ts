// The desktop app's main process: finds or starts the local daemon, confirms it through the local socket, keeps one
// connection of its own there (no credential), owns the windows, the menu and the system dialogs, and answers the
// bridge. Pages are the daemon's web client, signed in with one-time window tickets.

import electron from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { readFile } from 'node:fs/promises'
import { join, normalize, sep, extname, resolve } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { CommandId } from '@agentloft/sdk/commands.ts'
import { CLOSE_DAEMON_STOPPED, type Approve, type PageInfo, type ProjectId, type ProjectInfo, type Settings, type TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { BROWSER_PARTITION } from '@agentloft/sdk/bridge.ts'
import { PRESETS } from '@agentloft/sdk/client-settings.ts'
import { keeper, type Keeper } from './client-settings.ts'
import { ask, confirmWiden, readForDialog, type PluginSeen, type ProjectSeen } from './confirm.ts'
import { binaries, coalesce, connectMain, logFile, paths, run, serviceStatus, start, type Paths, type Step } from './daemon.ts'
import { childEnv, importCommand } from './environment.ts'
import { SKIPPED_LOGIN, onLaunch, plan, remember, remembered, throwaway, withLog, type How } from './first-run.ts'
import { EVENTS, folderDialog, linkTarget, serve, type FolderPurpose, type Handlers, type Sender } from './ipc.ts'
import { template } from './menu.ts'
import { quit as quitFlow, whatStops, within } from './quit.ts'
import { guardGuest, guardSession, mayAttach } from './pages.ts'
import { lastPress } from './presses.ts'
import { makeWindow, onScreen, readSaved, startUrl, windowSaver, permitted, projectOf, requestAllowed, type Saved, type WindowKind } from './windows.ts'

const { app, BrowserWindow: Windows, Menu, dialog, ipcMain, protocol, screen, session } = electron

// An agent's token never reaches main or anything it starts; a packaged app takes no other binaries.
delete process.env.AGENTLOFT_TOKEN
if (electron.app.isPackaged) {
  delete process.env.AGENTLOFT_DAEMON
  delete process.env.AGENTLOFT_ALOFT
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
const PRELOAD = join(here, 'preload.cjs')
const FIRST_RUN_PRELOAD = join(here, 'first-run-preload.cjs')
const FIRST_RUN_DIR = join(here, 'first-run')
/** Unpackaged, the binaries are the repo's build unless the variables name others. */
const bins = binaries(env, app.isPackaged ? resolve(process.execPath, '..') : resolve(app.getAppPath(), '../target/debug'), app.isPackaged)

let where: Paths | null = null
let main: { client: Client; port: number } | null = null
let model: { projects: ProjectInfo[]; tabs: TabInfo[]; pages: PageInfo[]; settings: Settings | null } = { projects: [], tabs: [], pages: [], settings: null }
/** The app's own settings, read before the first window opens. */
let own: Keeper | null = null
const wins = new Map<number, { window: BrowserWindow; kind: WindowKind }>()
/** Set once the app may exit; until then a quit request goes through the quit flow. */
let quitting = false
/** Windows whose page load was refused while the daemon was away; they load again once it is back. */
const refused = new Set<number>()
/** A stop is under way: windows close without being forgotten. */
let stopping = false

const origin = () => (main ? `http://localhost:${main.port}` : null)
const userData = () => app.getPath('userData')

function sender(e: IpcMainInvokeEvent): Sender | null {
  const f = e.senderFrame
  if (!f) return null
  return { top: f.parent === null, url: f.url, kind: wins.get(e.sender.id)?.kind.kind ?? null }
}

// ── windows ──

/** Whether a window's page (at `url`) may have this webview: a page of its own project's. A window whose address names
 * no project shows one the client picked, so there any project's. */
function pageMayAttach(url: string, params: Record<string, string>): boolean {
  const project = projectOf(url)
  return mayAttach(params, model.pages.filter((p) => project === null || p.project === project))
}

function open(kind: WindowKind): BrowserWindow {
  const w = kind.kind === 'firstRun' ? makeWindow(kind, FIRST_RUN_PRELOAD, scratch ? ['--agentloft-throwaway'] : []) : makeWindow(kind, PRELOAD, [], pageMayAttach)
  const id = w.webContents.id
  // First run is over once a project window is there.
  if (kind.kind === 'project') for (const r of wins.values()) if (r.kind.kind === 'firstRun') r.window.close()
  wins.set(id, { window: w, kind })
  const changed = () => {
    broadcastWindows()
    void saveWindows()
  }
  w.webContents.on('did-navigate-in-page', changed)
  w.webContents.on('did-navigate', changed)
  w.on('moved', changed)
  w.on('resized', changed)
  // The page's title row leaves the window buttons room only while they show: not in full screen.
  w.on('enter-full-screen', () => w.webContents.send(EVENTS.fullScreen, true))
  w.on('leave-full-screen', () => w.webContents.send(EVENTS.fullScreen, false))
  w.on('closed', () => {
    wins.delete(id)
    // On Linux the last window closing ends the app: the windows are remembered as they were, not as none.
    if (!mac && projectWindows().length === 0) return
    if (!stopping && !quitting) changed()
  })
  return w
}

/** At most this many project windows: a page cannot open windows without end. */
const MAX_WINDOWS = 32

function projectWindows(): { window: BrowserWindow; project: ProjectId | null; port: number }[] {
  return [...wins.values()]
    .filter((r) => r.kind.kind === 'project' && !r.window.isDestroyed())
    .map((r) => ({
      window: r.window,
      project: projectOf(r.window.webContents.getURL()),
      port: r.kind.kind === 'project' ? r.kind.port : 0,
    }))
}

function windowList(asking: number) {
  return projectWindows().map(({ window, project }) => ({ window: window.id, project, here: window.webContents.id === asking }))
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
  const list: Saved[] = projectWindows().map(({ window, project }) => ({ project, bounds: window.getBounds() }))
  if (!now) return saver.save(list)
  return saver.flush(list)
}

/** Writes a save still waiting, and nothing new: the windows as they were last remembered. */
const pendingSave = (): Promise<void> => saver?.flush() ?? Promise.resolve()

async function savedWindows(): Promise<Saved[]> {
  return readSaved(join(userData(), 'windows.json'))
}

/** Brings the project's window forward, else opens one; `another`: always one more ("Open in a new window");
 * `terminal`: the project's tab to show there. False when nothing was shown. */
function openProject(id: ProjectId | null, another = false, terminal?: number): boolean {
  if (!main) return false
  // Only a project agentloft has, and a window on the daemon as it is now (one left from an earlier port is dead).
  if (id !== null && !model.projects.some((p) => p.id === id)) return false
  const found = another ? undefined : projectWindows().find((w) => w.project === id && w.port === main!.port)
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
  const all = projectWindows()
  const on = all.filter((w) => w.project === id)
  if (on.length === 0) return
  const keep = on.length === all.length ? (on.find((w) => w.window.isFocused()) ?? on[0]!) : null
  for (const w of on) if (w !== keep) w.window.close()
  keep?.window.webContents.send(EVENTS.projectClosed, id)
}

function focused(): BrowserWindow | null {
  return Windows.getFocusedWindow() ?? projectWindows()[0]?.window ?? null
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
  const preset = own?.now()?.preset ?? PRESETS.mac
  const otherPreset = PRESETS.other
  const projects = model.projects.filter((p) => p.open).map((p) => ({ id: p.id, name: p.name }))
  const t = template({ preset, otherPreset, projects, command, openProject, quit: () => void explicitQuit() })
  Menu.setApplicationMenu(Menu.buildFromTemplate(t))
}

// ── the daemon ──

function startDeps(onStep?: (s: Step) => void) {
  return { env, mac, daemon: bins.daemon, aloft: bins.aloft, socket: where!.socket, port: portArg() ?? (scratch ? 0 : undefined), onStep }
}

/** Main's connection is up: keep the state current, and open the windows. It becomes main's only once its state has
 * come: a connection that drops before (the daemon restarting meanwhile) is let go, and main looks again. */
async function connected(m: { client: Client; port: number }, windows: 'restore' | 'none'): Promise<void> {
  const c = m.client
  const sync = async () => {
    const s = await c.sync()
    model = { projects: s.projects, tabs: s.tabs, pages: s.pages, settings: s.settings }
    buildMenu()
  }
  c.on('project.changed', (p) => {
    const was = model.projects.find((q) => q.id === p.id)
    model.projects = [...model.projects.filter((q) => q.id !== p.id), p]
    buildMenu()
    if (!p.open && was?.open !== false) projectClosed(p.id)
  })
  c.on('project.removed', (p) => void (model.projects = model.projects.filter((q) => q.id !== p.project)))
  c.on('terminal.changed', (t) => void (model.tabs = [...model.tabs.filter((u) => u.terminal !== t.terminal), t]))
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
  // Windows opened on an earlier port (a daemon back on another one): the same page on this port. The kind is the one
  // the window's guard holds, so its navigation rule moves with it.
  for (const [id, r] of wins) {
    if (r.kind.kind !== 'project' || r.kind.port === m.port || r.window.isDestroyed()) continue
    const was = `http://localhost:${r.kind.port}`
    const url = r.window.webContents.getURL()
    r.kind.port = m.port
    refused.delete(id)
    const here = url.startsWith(`${was}/`) ? `http://localhost:${m.port}${url.slice(was.length)}` : startUrl(r.kind)
    void r.window.loadURL(here).catch(() => {})
  }
  for (const id of refused) {
    const r = wins.get(id)
    if (r && !r.window.isDestroyed()) r.window.webContents.reload()
  }
  refused.clear()
  if (windows === 'restore') {
    // Only windows of projects that still exist come back.
    const saved = (await savedWindows()).filter((s) => s.project === null || model.projects.some((p) => p.id === s.project))
    if (saved.length === 0) open({ kind: 'project', project: null, port: m.port })
    const areas = screen.getAllDisplays().map((d) => d.workArea)
    for (const s of saved.slice(0, MAX_WINDOWS)) {
      const bounds = s.bounds && onScreen(s.bounds, areas) ? s.bounds : undefined
      open({ kind: 'project', project: s.project, port: m.port, bounds })
    }
  }
}

function onMainClosed(c: Client, code: number): void {
  if (main?.client !== c) return
  main = null
  if (code === CLOSE_DAEMON_STOPPED) return void stopped()
  if (quitting) return
  // The daemon restarted or went away: look for it again; the pages reconnect by themselves.
  lookAgain('none')
}

/** Looks for the daemon again, every second, until main has a connection; `windows`: what to open once it has. */
function lookAgain(windows: 'restore' | 'none'): void {
  const again = async () => {
    if (quitting || stopping || main || !where) return
    const m = await connectMain(where.socket)
    if (m) await connected(m, windows).catch(() => {})
    else setTimeout(() => void again(), 1000)
  }
  setTimeout(() => void again(), 500)
}

/** After a stop, whoever asked: the windows are remembered and closed; nothing starts by itself. On Linux the app
 * ends; on macOS it stays in the Dock, and a click on it starts agentloft again. */
function stopped(): void {
  stopping = true
  void saveWindows(true).finally(() => {
    for (const { window } of wins.values()) if (!window.isDestroyed()) window.close()
    if (!mac) {
      quitting = true
      app.exit(0)
    }
  })
}

async function boot(): Promise<void> {
  stopping = false
  const p = await paths(bins.daemon, env)
  if (typeof p === 'string') {
    open({ kind: 'firstRun' })
    return
  }
  where = p
  const m = await connectMain(p.socket)
  if (m) return connected(m, 'restore')
  const how = onLaunch(scratch ? null : await serviceStatus(bins.aloft, env), await remembered(userData()), scratch)
  if (how === 'ask') {
    open({ kind: 'firstRun' })
    return
  }
  const r = await start(how, startDeps())
  const up = 'port' in r ? await connectMain(p.socket) : null
  if (up) await connected(up, 'restore')
  else open({ kind: 'firstRun' })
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
async function widen(e: IpcMainInvokeEvent, what: Parameters<typeof confirmWiden>[2]): Promise<string | null> {
  // The words come from main's own model: the project's name and its tabs' titles, never the page's.
  // What main cannot read is a failure the window shows; null is only the person's no.
  let seen: ProjectSeen | null = null
  if (what.kind === 'invite' || what.kind === 'browserFolder') {
    const p = await readForDialog('the project', () => model.projects.find((q) => q.id === what.project) ?? null)
    const tabs = model.tabs.filter((t) => t.project === p.id).map((t) => ({ terminal: t.terminal, title: t.title }))
    seen = { name: p.name, tabs }
  }
  let plugin: PluginSeen | null = null
  if (what.kind === 'install' || what.kind === 'settingsGrant' || what.kind === 'visibility')
    plugin = await readForDialog(what.kind === 'install' ? 'what this plugin asks for' : 'the plugin', () => pluginSeen(what))
  const network =
    what.kind === 'network' ? await readForDialog('the network settings', async () => (main ? (await main.client.call('network.get', {})).settings : null)) : null
  const w = Windows.fromWebContents(e.sender)
  if (!(await confirmWiden(dialog, w, what, seen, mac, plugin, network))) return null
  if (!main) throw new Error('agentloft is not connected')
  return (await main.client.call('access.approve', { what })).approval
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

const handlers: Handlers = {
  clientSettings: async () => own?.now() ?? null,
  setClientSettings: async (_e, ...[change]: [Record<string, unknown>]) => {
    const next = await own!.set(change)
    for (const { window } of projectWindows()) window.webContents.send(EVENTS.clientSettings, next)
    buildMenu()
  },
  ticket: async () => {
    if (!main) throw new Error('not connected')
    return (await main.client.call('access.windowTicket', {})).ticket
  },
  confirmWiden: async (e, ...[what]: [Parameters<typeof confirmWiden>[2]]) => {
    if (!main) throw new Error('agentloft is not connected')
    if (confirming.has(e.sender.id)) return null
    confirming.add(e.sender.id)
    try {
      return await widen(e, what)
    } finally {
      confirming.delete(e.sender.id)
    }
  },
  openProject: async (e, ...[id, active, terminal]: [ProjectId, boolean, number | null]) => {
    if (!personAsked(e.sender.id, active)) throw new Error('a window opens only on a click or a key')
    await openAsked(id, false, terminal ?? undefined)
  },
  openWindow: async (e, ...[id, active]: [ProjectId, boolean]) => {
    if (!personAsked(e.sender.id, active)) throw new Error('a window opens only on a click or a key')
    await openAsked(id, true)
  },
  // The preload sends it only during a click (navigator.userActivation); the URL was checked with the arguments.
  openLink: async (_e, ...[url]: [string]) => {
    const target = linkTarget(url)
    if (target) await electron.shell.openExternal(target)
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
  quit: async () => void explicitQuit(),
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

async function firstRunStart(e: IpcMainInvokeEvent, how: How): Promise<void> {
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
  await connected(m, 'restore')
}

// ── quit ──

async function explicitQuit(): Promise<void> {
  const name = (id: string) => model.projects.find((p) => p.id === id)?.name ?? id
  await quitFlow({
    setting: () => (main ? (model.settings?.whenAppQuits ?? 'keep') : 'keep'),
    lines: () => whatStops(model.tabs, name),
    ask: (words) => ask(dialog, focused(), words, mac),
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

if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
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
    if (mac || stopping) return
    quitting = true
    void pendingSave().finally(() => app.quit())
  })

  app.on('activate', () => {
    if (wins.size > 0) return
    if (main) openProject(null)
    else void boot()
  })

  void app.whenReady().then(async () => {
    own = await keeper(userData(), mac)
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
    s.on('will-download', (e) => e.preventDefault())

    guardSession(session.fromPartition(BROWSER_PARTITION), () => main?.port ?? null)

    protocol.handle('agentloft-app', async (req) => {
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

    serve(ipcMain, sender, origin, handlers, { start: firstRunStart })
    buildMenu()
    await boot()
  })
}
