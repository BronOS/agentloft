// The bridge's other end. Main answers a verb only when it comes from the top frame of one of the app's own windows,
// at exactly the confirmed daemon's origin (or, for the first-run page, at its private scheme), with arguments of the
// verb's exact shape. Anything else is refused the same way: no hint of why.

import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { Approve, NetworkSettings, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { daemonId, parseReport, webOrigin } from './daemons.ts'
import type { Named } from './updates.ts'

/** The project window's verbs (`sdk/src/bridge.ts`), and the first-run page's two. */
/** What a folder from the system's picker is for: a plugin to add, or a project to open. */
export type FolderPurpose = 'plugin' | 'project'
const FOLDER_DIALOGS: Record<FolderPurpose, { title: string; buttonLabel: string }> = {
  plugin: { title: 'Add a plugin from a folder', buttonLabel: 'Choose' },
  project: { title: 'Open a project', buttonLabel: 'Open' },
}
const isFolderPurpose = (x: unknown): x is FolderPurpose => typeof x === 'string' && Object.hasOwn(FOLDER_DIALOGS, x)

/** The system folder dialog's title and button, in the words of the page that asked. */
export function folderDialog(purpose: FolderPurpose): { title: string; buttonLabel: string } {
  return { ...FOLDER_DIALOGS[purpose] }
}

export const VERBS = ['ticket', 'confirmWiden', 'seeUpdate', 'confirmUpdates', 'approveUpdate', 'openProject', 'openWindow', 'openLink', 'windows', 'quit', 'loginItem', 'setLoginItem', 'chooseFolder', 'lastPress', 'fullScreen', 'clientSettings', 'setClientSettings', 'daemons', 'openDaemon', 'forgetDaemon', 'updateDaemon', 'appPage', 'savesText', 'textSaved', 'report', 'openInSystem', 'reveal'] as const
/** The smaller bridge of a window on another computer's daemon: nothing of this computer's folders, approvals, login item
 * or sign-in (docs/design/017-remote §7), and none of its files or apps. */
export const REMOTE_VERBS: readonly Verb[] = ['openProject', 'openWindow', 'openLink', 'windows', 'quit', 'lastPress', 'fullScreen', 'clientSettings', 'setClientSettings', 'daemons', 'openDaemon', 'forgetDaemon', 'updateDaemon', 'appPage', 'savesText', 'textSaved', 'report']
export const FIRST_RUN_VERBS = ['start', 'connect', 'connectSsh', 'reconnecting', 'reconnect', 'updating', 'update', 'cancelConnect', 'answer', 'keys', 'chooseKey', 'daemons', 'openDaemon', 'forgetDaemon', 'updateDaemon', 'close'] as const
export type FirstRunVerb = (typeof FIRST_RUN_VERBS)[number]
export type Verb = (typeof VERBS)[number]

/** The first-run page's origin: a private scheme, served from the app's own files. */
export const FIRST_RUN_ORIGIN = 'agentloft-app://first-run'

export const channel = (verb: string) => `agentloft:${verb}`
export const firstRunChannel = (verb: string) => `agentloft-first-run:${verb}`
export const EVENTS = { command: 'agentloft:command', switchUp: 'agentloft:switchUp', windows: 'agentloft:windows', show: 'agentloft:show', projectClosed: 'agentloft:projectClosed', fullScreen: 'agentloft:fullScreen', clientSettings: 'agentloft:clientSettings', daemons: 'agentloft:daemons', leave: 'agentloft:leave', downloadRefused: 'agentloft:downloadRefused', leaving: 'agentloft:leaving', progress: 'agentloft-first-run:progress', appDaemons: 'agentloft-first-run:daemons', question: 'agentloft-first-run:question', installing: 'agentloft-first-run:installing' }

const PROJECT = /^[A-Za-z0-9_-]{1,64}$/
/** A plugin id: reverse-DNS, at most 64 characters. */
const PLUGIN = /^(?=.{1,64}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/
/** A setting's key, as a manifest declares it. */
const FIELD_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,40}$/
/** A stage the daemon minted, and the sha256 of the manifest it holds. */
const STAGE = /^[A-Za-z0-9_-]{1,128}$/
const SHA256 = /^[0-9a-f]{64}$/

function exactKeys(o: object, keys: string[]): boolean {
  const own = Object.keys(o)
  return own.length === keys.length && keys.every((k) => own.includes(k))
}

function plainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype
}

function networkSettings(s: unknown): NetworkSettings | null {
  if (!plainObject(s) || !exactKeys(s, ['listen', 'port', 'allow', 'publicUrl'])) return null
  const { listen, port, allow, publicUrl } = s
  const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max
  if (!text(listen, 64) || !text(allow, 4096) || !text(publicUrl, 512)) return null
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { listen, port, allow, publicUrl }
}

const MAIL = /^[A-Za-z0-9.!#$&'*+/=^_`{|}~-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/

/** What a link the page hands to the system becomes: web pages as they are, a mail link with its address only (a
 * `?attach=` or `body=` is a mail program's business, not a page's), anything else nothing. */
export function linkTarget(url: string): string | null {
  if (url.length > 2048) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  // One plain address: no `%` (an encoded line break or comma would add headers or recipients), no list.
  if (u.protocol === 'mailto:') return MAIL.test(u.pathname) ? `mailto:${u.pathname}` : null
  if ((u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '') return u.href
  return null
}

/** A project id as the daemon mints them. */
export function projectId(v: unknown): v is ProjectId {
  return typeof v === 'string' && PROJECT.test(v)
}

/** A terminal's id: a whole number from 1 to 2^32 - 1, as the daemon gives them. */
export function terminalId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0xffff_ffff
}

/** A file's path as a page names it; which file that is, the daemon says. */
function filePath(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0')
}

/** What `confirmWiden` may ask for: one of the protocol's approvals, in its exact shape. */
export function approveOf(v: unknown): Approve | null {
  if (!plainObject(v)) return null
  if (v.kind === 'pair' && exactKeys(v, ['kind'])) return { kind: 'pair' }
  if (v.kind === 'invite' && exactKeys(v, ['kind', 'project', 'scope', 'tabs', 'expires']) && projectId(v.project)) {
    const { scope, tabs, expires } = v
    if (scope !== 'all' && scope !== 'only') return null
    if (expires !== 'hour' && expires !== 'day' && expires !== 'week') return null
    if (!Array.isArray(tabs) || tabs.length > 1000 || !tabs.every((t) => Number.isInteger(t) && t >= 0 && t < 2 ** 32)) return null
    // Sorted and each once, as the daemon compares them; "all" names no tab, "only" at least one.
    const sorted = [...new Set(tabs as number[])].toSorted((a, b) => a - b)
    if ((scope === 'all') !== (sorted.length === 0)) return null
    return { kind: 'invite', project: v.project, scope, tabs: sorted, expires }
  }
  if (v.kind === 'folder' && exactKeys(v, ['kind', 'project', 'folder', 'change']) && projectId(v.project)) {
    const { folder, change } = v
    return typeof change === 'boolean' && typeof folder === 'string' && folder.startsWith('/') && folder.length <= 4096 ? { kind: 'folder', project: v.project, folder, change } : null
  }
  if (v.kind === 'network' && exactKeys(v, ['kind', 'was', 'settings'])) {
    const [was, settings] = [networkSettings(v.was), networkSettings(v.settings)]
    return was && settings ? { kind: 'network', was, settings } : null
  }
  if (v.kind === 'install') {
    // What the page chose goes in the approval too (old data kept or deleted, the project it turns on in, no to the files it would open): the daemon
    // compares the whole of it with the install that follows.
    const keys = ['kind', 'stage', 'manifestHash', ...('oldData' in v ? ['oldData'] : []), ...('enableIn' in v ? ['enableIn'] : []), ...('openTypes' in v ? ['openTypes'] : [])]
    if (!exactKeys(v, keys)) return null
    const { stage, manifestHash, oldData, enableIn, openTypes } = v
    if (typeof stage !== 'string' || !STAGE.test(stage) || typeof manifestHash !== 'string' || !SHA256.test(manifestHash)) return null
    if (oldData !== undefined && oldData !== 'keep' && oldData !== 'delete') return null
    if (enableIn !== undefined && !projectId(enableIn)) return null
    // Named only to say no: without it the dialog says what the plugin takes over.
    if ('openTypes' in v && openTypes !== false) return null
    return { kind: 'install', stage, manifestHash, ...(oldData === undefined ? {} : { oldData }), ...(enableIn === undefined ? {} : { enableIn }), ...(openTypes === false ? { openTypes } : {}) }
  }
  const plugin = typeof v.plugin === 'string' && PLUGIN.test(v.plugin) ? v.plugin : null
  if (v.kind === 'visibility' && exactKeys(v, ['kind', 'plugin', 'project']) && plugin && projectId(v.project))
    return { kind: 'visibility', plugin, project: v.project }
  if (v.kind === 'settingsGrant' && plugin) {
    const inProject = 'project' in v
    if (!exactKeys(v, inProject ? ['kind', 'plugin', 'project', 'key', 'value'] : ['kind', 'plugin', 'key', 'value'])) return null
    if (inProject && !projectId(v.project)) return null
    // A granting setting is a folder, a program or a server (one string), or a program's arguments (a list of them).
    const { key, value } = v
    const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 4096
    const ok = text(value) || (Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(text))
    if (typeof key !== 'string' || !FIELD_KEY.test(key) || !ok) return null
    return { kind: 'settingsGrant', plugin, ...(inProject ? { project: v.project as ProjectId } : {}), key, value: Array.isArray(value) ? [...(value as string[])] : value }
  }
  return null
}

/** A stage and its manifest, as "Update all" names one. */
function namedUpdate(v: unknown): Named | null {
  if (!plainObject(v) || !exactKeys(v, ['stage', 'manifestHash'])) return null
  const { stage, manifestHash } = v
  return typeof stage === 'string' && STAGE.test(stage) && typeof manifestHash === 'string' && SHA256.test(manifestHash) ? { stage, manifestHash } : null
}

/** The arguments of `verb` when they have its exact shape, else null. */
export function argsOf(verb: string, args: unknown[]): unknown[] | null {
  switch (verb) {
    case 'ticket':
    case 'windows':
    case 'loginItem':
    case 'lastPress':
    case 'fullScreen':
    case 'clientSettings':
    case 'daemons':
    case 'savesText':
    case 'reconnecting':
    case 'reconnect':
    case 'updating':
    case 'update':
    case 'cancelConnect':
    case 'keys':
    case 'chooseKey':
    case 'close':
      return args.length === 0 ? [] : null
    case 'setClientSettings':
      // Its fields are checked one by one where it is kept (client-settings.ts).
      return args.length === 2 && plainObject(args[0]) && typeof args[1] === 'boolean' ? [args[0], args[1]] : null
    case 'confirmWiden': {
      const what = args.length === 1 ? approveOf(args[0]) : null
      return what ? [what] : null
    }
    case 'seeUpdate':
      return args.length === 1 && typeof args[0] === 'string' && STAGE.test(args[0]) ? [args[0]] : null
    case 'confirmUpdates': {
      // As many as there are plugins: main asks in several questions, and each must be one it read.
      if (args.length !== 1 || !Array.isArray(args[0]) || !args[0].length) return null
      const all = args[0].map(namedUpdate)
      return all.every((n) => n !== null) ? [all] : null
    }
    case 'approveUpdate': {
      const one = args.length === 1 ? namedUpdate(args[0]) : null
      return one ? [one] : null
    }
    case 'openProject':
      // The preload adds whether the person's click or key is behind it, then the tab to show, or null.
      return args.length === 3 && projectId(args[0]) && typeof args[1] === 'boolean' && (args[2] === null || terminalId(args[2]))
        ? [args[0], args[1], args[2]]
        : null
    // Whether the page still has the only copy of a text.
    case 'textSaved':
    // Whether the person's click or key is behind it.
    case 'quit':
      return args.length === 1 && typeof args[0] === 'boolean' ? [args[0]] : null
    case 'openWindow':
      // The preload adds whether the person's click or key is behind it.
      return args.length === 2 && projectId(args[0]) && typeof args[1] === 'boolean' ? [args[0], args[1]] : null
    case 'openInSystem':
    case 'reveal':
      // The preload adds whether the person's click or key is behind it.
      return args.length === 3 && projectId(args[0]) && filePath(args[1]) && typeof args[2] === 'boolean' ? [args[0], args[1], args[2]] : null
    case 'openLink':
      return args.length === 1 && typeof args[0] === 'string' && linkTarget(args[0]) !== null ? [args[0]] : null
    case 'setLoginItem':
      return args.length === 1 && typeof args[0] === 'boolean' ? [args[0]] : null
    case 'chooseFolder':
      // The preload adds whether the person's click or key is behind it; then what the folder is for.
      return args.length === 2 && typeof args[0] === 'boolean' && isFolderPurpose(args[1]) ? [args[0], args[1]] : null
    case 'openDaemon':
    case 'forgetDaemon':
    case 'updateDaemon':
      // The preload adds whether the person's click or key is behind it.
      return args.length === 2 && daemonId(args[0]) && typeof args[1] === 'boolean' ? [args[0], args[1]] : null
    case 'appPage':
      return args.length === 2 && (args[0] === 'connect' || args[0] === 'reconnect' || args[0] === 'install' || args[0] === 'daemons') && typeof args[1] === 'boolean' ? [args[0], args[1]] : null
    case 'report': {
      const r = args.length === 1 ? parseReport(args[0]) : null
      return r ? [r] : null
    }
    case 'connect':
      return args.length === 1 && typeof args[0] === 'string' && args[0].length <= 4096 ? [args[0]] : null
    case 'connectSsh': {
      // Read once more, with words for what is wrong, by `parseForm`.
      const f = args.length === 1 ? args[0] : null
      const keys = ['to', 'port', 'auth', 'key', 'password']
      return plainObject(f) && exactKeys(f, keys) && keys.every((k) => typeof f[k] === 'string' && (f[k] as string).length <= 4096) ? [f] : null
    }
    case 'answer':
      return args.length === 2 && Number.isInteger(args[0]) && (args[1] === null || (typeof args[1] === 'string' && args[1].length <= 4096)) ? [args[0], args[1]] : null
    case 'start':
      return args.length === 1 && (args[0] === 'login' || args[0] === 'app') ? [args[0]] : null
    default:
      return null
  }
}

/** The origin of a URL the way the guards compare it: `http://localhost:7433`, the first-run scheme, or null. */
export function originOf(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol === 'http:' && u.hostname === 'localhost' && u.username === '' && u.password === '') {
    return u.origin
  }
  if (u.protocol === 'agentloft-app:' && u.host === 'first-run') return FIRST_RUN_ORIGIN
  return null
}

/** The sending frame as the guard sees it. */
export interface Sender {
  /** The frame has no parent. */
  top: boolean
  url: string
  /** The window it belongs to is one of the app's, of this kind. */
  kind: 'project' | 'firstRun' | null
  /** The other computer's daemon the window is on, by its origin. */
  remote?: string | undefined
}

/** Whether a call may be answered: the top frame of an app window, at the origin that kind of window must have. */
export function allowed(s: Sender | null, want: 'project' | 'firstRun', daemonOrigin: string | null, verb?: Verb): boolean {
  if (!s || !s.top || s.kind !== want) return false
  if (s.remote !== undefined) {
    if (verb === undefined || !REMOTE_VERBS.includes(verb)) return false
    // The app's own "does not answer" page, shown in that window, opens the list of daemons and nothing else.
    return webOrigin(s.url) === s.remote || (verb === 'appPage' && originOf(s.url) === FIRST_RUN_ORIGIN)
  }
  if (verb === 'report') return false
  const origin = originOf(s.url)
  return want === 'firstRun' ? origin === FIRST_RUN_ORIGIN : daemonOrigin !== null && origin === daemonOrigin
}

export type Handlers = Record<Verb, (event: IpcMainInvokeEvent, ...args: never[]) => Promise<unknown>>
export type FirstRunHandlers = Record<FirstRunVerb, (event: IpcMainInvokeEvent, ...args: never[]) => Promise<unknown>>

/** Registers every verb. `sender` describes an event's frame; `origin` is the confirmed daemon's, or null. */
export function serve(
  ipc: Pick<IpcMain, 'handle'>,
  sender: (e: IpcMainInvokeEvent) => Sender | null,
  origin: () => string | null,
  handlers: Handlers,
  firstRun: FirstRunHandlers,
): void {
  const refuse = () => Promise.reject(new Error('refused'))
  for (const verb of VERBS) {
    ipc.handle(channel(verb), (e, ...raw: unknown[]) => {
      const args = argsOf(verb, raw)
      if (!args || !allowed(sender(e), 'project', origin(), verb)) return refuse()
      return (handlers[verb] as (e: IpcMainInvokeEvent, ...a: unknown[]) => Promise<unknown>)(e, ...args)
    })
  }
  for (const verb of FIRST_RUN_VERBS) {
    ipc.handle(firstRunChannel(verb), (e, ...raw: unknown[]) => {
      const args = argsOf(verb, raw)
      if (!args || !allowed(sender(e), 'firstRun', null)) return refuse()
      return (firstRun[verb] as (e: IpcMainInvokeEvent, ...a: unknown[]) => Promise<unknown>)(e, ...args)
    })
  }
}
