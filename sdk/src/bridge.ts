// What the desktop app's preload exposes to its windows as `window.agentloft`: fixed verbs, answered by the app's main
// process only for the window's own page. `null` in a browser.

import type { ClientSettings } from './client-settings.ts'
import type { CommandId } from './commands.ts'
import type { Approve, ProjectId } from './protocol.gen.ts'

/** A window of the desktop app, and which project it shows; `here`: the window asking. */
/** The session the Browser's pages have in the desktop app, apart from the window's: agentloft's sign-in is not in
 * it. */
export const BROWSER_PARTITION = 'persist:browser'

export interface OpenWindow {
  window: number
  project: ProjectId | null
  here: boolean
}

export interface Bridge {
  platform: 'mac' | 'linux'
  /** A one-time window ticket to sign in with; asked for every connection, never stored. */
  ticket(): Promise<string>
  /** Shows the system's own confirmation; the approval when the person allowed it, else `null`. */
  confirmWiden(what: Approve): Promise<string | null>
  /** Opens a web or mail link in the system's browser or mail program; only during a click or a key press (a mail
   * link loses its query). */
  openLink(url: string): Promise<void>
  /** Brings the project's window to the front, opening one when there is none; with `terminal`, showing that tab of the
   * project. */
  openProject(id: ProjectId, terminal?: number): Promise<void>
  /** Opens one more window onto the project, beside any it has already ("Open in a new window"). */
  openWindow(id: ProjectId): Promise<void>
  windows(): Promise<OpenWindow[]>
  onWindows(cb: (w: OpenWindow[]) => void): () => void
  /** Another window opened one of this window's project's tabs here: the page shows it. */
  onShow(cb: (terminal: number) => void): () => void
  /** This window's project was closed and no other window is open: the window stays and shows the next open project. */
  onProjectClosed(cb: (project: ProjectId) => void): () => void
  quit(): Promise<void>
  /** A command chosen in the app's menu. */
  onCommand(cb: (id: CommandId) => void): () => void
  /** Whether the app starts at login; `foreign`: a login item the app did not make, left alone. */
  loginItem(): Promise<'on' | 'off' | 'foreign'>
  /** Turning it on asks with a system dialog first; `denied`: the person said no. */
  setLoginItem(on: boolean): Promise<'on' | 'off' | 'foreign' | 'denied'>
  /** The system's folder picker, titled for what the folder is for: a plugin to add from this computer, or a project
   * to open. The folder chosen, or null. */
  chooseFolder(purpose: 'plugin' | 'project'): Promise<string | null>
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
}

export const bridge: Bridge | null = (globalThis as { agentloft?: Bridge }).agentloft ?? null
