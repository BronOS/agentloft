// What the desktop app's preload exposes to its windows as `window.agentloft`: fixed verbs, answered by the app's main
// process only for the window's own page. `null` in a browser.

import type { ClientSettings } from './client-settings.ts'
import type { CommandId } from './commands.ts'
import type { Approve, ProjectId } from './protocol.gen.ts'

/** The session the Browser's pages have in the desktop app, apart from the window's: agentloft's sign-in is not in
 * it. */
export const BROWSER_PARTITION = 'persist:browser'

/** A window of the desktop app, and which project it shows; `here`: the window asking. */
export interface OpenWindow {
  window: number
  project: ProjectId | null
  here: boolean
}

/** A daemon the app connects to. */
export interface DaemonRow {
  /** `here`: this computer's own; else its origin. */
  id: string
  name: string
  /** Its URL, or for one over SSH what `ssh` is told: to read, not to open. */
  url: string
  /** `none`: this computer has no daemon. `notAllowed`: this app was removed from it. `asks`: over SSH, and the
   * connection waits for the person (a password, a passphrase). */
  state: 'answering' | 'away' | 'notAllowed' | 'none' | 'asks'
  /** How many of its tabs need the person. */
  needs: number
  projects: number
  /** The window asking is one of its. */
  current: boolean
  /** Its version beside the app's, when they differ. */
  version: 'older' | 'newer' | null
  /** The app can bring its own version there: which version it has, and which comes. An older app does not say. */
  update?: { was: string; comes: string } | null
}

/** What a page of another computer's daemon tells the app: main holds no key of its own there. */
export type DaemonReport =
  | { kind: 'here'; computer: string; needs: number; projects: number; protocol: number; newClients: { id: string; name: string }[] }
  /** The page is up, and its connection to the daemon is not. */
  | { kind: 'away' }
  | { kind: 'notAllowed' }
  | { kind: 'linkFailed'; reason: 'spent' | 'missing' | 'limited' | 'refused' | 'unreachable' }

/** The app's own pages: connect to another daemon, connect this window's again (over SSH), install one here, the list
 * of them. */
export type AppPage = 'connect' | 'reconnect' | 'install' | 'daemons'

/** What every window of the app has, whichever computer its daemon is on. */
export interface AppWindow {
  platform: 'mac' | 'linux'
  /** Opens a web or mail link in the system's browser or mail program; only during a click or a key press (a mail
   * link loses its query). */
  openLink(url: string): Promise<void>
  /** Brings the project's window to the front, opening one when there is none; with `terminal`, showing that tab of the
   * project. */
  openProject(id: ProjectId, terminal?: number): Promise<void>
  /** Opens one more window onto the project, beside any it has already ("Open in a new window"). */
  openWindow(id: ProjectId): Promise<void>
  /** The windows on this window's daemon. */
  windows(): Promise<OpenWindow[]>
  onWindows(cb: (w: OpenWindow[]) => void): () => void
  /** Another window opened one of this window's project's tabs here: the page shows it. */
  onShow(cb: (terminal: number) => void): () => void
  /** This window's project was closed and no other window is open: the window stays and shows the next open project. */
  onProjectClosed(cb: (project: ProjectId) => void): () => void
  quit(): Promise<void>
  /** A command chosen in the app's menu. */
  onCommand(cb: (id: CommandId) => void): () => void
  /** Ctrl let go inside a page of the Browser, after Ctrl+Tab there opened the tab switcher. An older app has none. */
  onSwitchUp?(cb: () => void): () => void
  /** The window's last mouse press, in the page's pixels, if it was a moment ago: a press inside a frame from another
   * origin never reaches the page, so the page asks main, which sees it first. */
  lastPress(): Promise<{ x: number; y: number } | null>
  /** Whether the window is in full screen, where macOS hides its window buttons: the page's title row leaves them room
   * only while they show. */
  fullScreen(): Promise<boolean>
  onFullScreen(cb: (full: boolean) => void): () => void
  /** The app's own settings, for all its windows; `null` while it has none. An app older than the page has not these
   * three: the page then keeps its own, as in a browser. */
  clientSettings?(): Promise<ClientSettings | null>
  /** Each good field is taken; a bad one leaves what was there. */
  setClientSettings?(change: Partial<ClientSettings>): Promise<void>
  onClientSettings?(cb: (s: ClientSettings) => void): () => void
  /** The daemons this app connects to, this computer's first. An app older than the page has not this part. */
  daemons?(): Promise<DaemonRow[]>
  onDaemons?(cb: (rows: DaemonRow[]) => void): () => void
  /** Brings a window on that daemon to the front, or opens its last project; only during a click or a key press, as
   * the two below. */
  openDaemon?(id: string): Promise<void>
  /** Forgets that daemon here, after the system's own question. */
  forgetDaemon?(id: string): Promise<void>
  /** Shows the app's own question whether to update agentloft on that server; only during a click or a key press. An older
   * app has not this. */
  updateDaemon?(id: string): Promise<void>
  /** Opens a page of the app's own, which alone connects and installs. */
  appPage?(page: AppPage): Promise<void>
  /** The page keeps typed text: from now on the app asks it to save before the window goes (closed, quit, or moved to
   * another address), and waits for `save` up to 2 s. It says whether this page has the only copy of a text, so that the
   * app asks the person first. An older app does not. `drafts`: the page's storage goes too, so a draft there is no copy;
   * an older app does not say it. */
  onLeaving?(save: (drafts?: boolean) => Promise<boolean>): () => void
}

/** What only a window on another computer's daemon has. */
export interface RemoteWindow extends AppWindow {
  report(r: DaemonReport): Promise<void>
  /** The app forgets this daemon: the page gives up its access there. */
  onLeave(cb: () => void): () => void
  /** The app did not take the page's own download at `/d/<token>`: the person had not just pressed something, as far as the
   * app saw. An app older than the page does not say so. */
  onDownloadRefused?(cb: (token: string) => void): () => void
}

/** The whole bridge: a window on this computer's own daemon. */
export interface Bridge extends AppWindow {
  /** A one-time window ticket to sign in with; asked for every connection, never stored. */
  ticket(): Promise<string>
  /** Shows the system's own confirmation; the approval when the person allowed it, else `null`. */
  confirmWiden(what: Approve): Promise<string | null>
  /** "Update all" (ADR 0081): the app reads a staged update for itself, while it is staged; `false` when it needs its own
   * question (`confirmWiden`). An app older than the page has not these three. */
  seeUpdate?(stage: string): Promise<boolean>
  /** One system confirmation for all of them, in the app's own words from what it read; `false` when the person allowed none. */
  confirmUpdates?(all: { stage: string; manifestHash: string }[]): Promise<boolean>
  /** After that yes, the approval for one of them: once each, in that order, for a few minutes, in this window. The stage may be
   * a new one of the same update. */
  approveUpdate?(one: { stage: string; manifestHash: string }): Promise<string>
  /** Whether the app starts at login; `foreign`: a login item the app did not make, left alone. */
  loginItem(): Promise<'on' | 'off' | 'foreign'>
  /** Turning it on asks with a system dialog first; `denied`: the person said no. */
  setLoginItem(on: boolean): Promise<'on' | 'off' | 'foreign' | 'denied'>
  /** The system's folder picker, titled for what the folder is for: a plugin to add from this computer, or a project
   * to open. The folder chosen, or null. */
  chooseFolder(purpose: 'plugin' | 'project'): Promise<string | null>
  /** Opens a project's file with the system's app for its kind, `path` as in `files.open`; only during a click or a key
   * press. Rejects, with words for the person, for one that would run instead of being shown. An app older than the page
   * has not these two. */
  openInSystem?(project: ProjectId, path: string): Promise<void>
  /** Shows it in Finder, or in the file manager. */
  reveal?(project: ProjectId, path: string): Promise<void>
  /** Where a file is on this computer that the person dropped or chose in this window; empty for one that is on no disk. An
   * app older than the page has not this. */
  pathOf?(file: File): string
}

/** Any window of the app; `null` in a browser. */
export const appWindow: AppWindow | null = (globalThis as { agentloft?: AppWindow }).agentloft ?? null

/** The whole bridge, in a window on this computer's own daemon; `null` in a browser, and in a window on another
 * computer's daemon: this computer's folders, approvals and login item are not that page's business. */
export const bridge: Bridge | null = appWindow && 'ticket' in appWindow ? (appWindow as Bridge) : null

/** A window on another computer's daemon; `null` anywhere else. */
export const remoteWindow: RemoteWindow | null = appWindow && 'report' in appWindow ? (appWindow as RemoteWindow) : null
