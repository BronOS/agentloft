// What every screen reads: the session (to call the daemon), the model, and the look. The main window adds its own:
// its project, layout and view, the calls it makes, and the dialogs it asks for.

import type { Layout, LayoutItem, Leaf, PageInfo, RoomInfo, FileInfo, ProjectInfo, TabInfo, TrashAskData, ViewInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { createContext, useContext, useSyncExternalStore } from 'react'
import type { Look } from './look.ts'
import type { Actions } from './main/actions.ts'
import type { PanelState, PanelStore } from './main/panelStore.ts'
import type { PaletteRow } from './plugins/Palette.tsx'
import type { Model } from './session/model.ts'
import type { Session } from './session/session.ts'

export interface AppContext {
  session: Session
  model: Model
  look: Look
  guest: boolean
}

export const App = createContext<AppContext | null>(null)

export function useApp(): AppContext {
  const app = useContext(App)
  if (!app) throw new Error('useApp outside the app')
  return app
}

/** A refusal or failure as a sentence for the person. */
export function why(e: unknown): string {
  return plain(e instanceof Error ? e.message.replace(/^\w+: /, '') : String(e), MAX_WHY)
}

/** The most characters a failure's words are shown with: a plugin's error may be megabytes. */
const MAX_WHY = 300
/** The most marks drawn on one letter: past it they only pile up over other lines. */
const MAX_MARKS = 4
const PICTOGRAPH = /\p{Extended_Pictographic}/u

/** The name of something on the disk as the disk has it, white space and length included, without what would write over the
 * words around it or hide in it. For `white-space: pre-wrap`. */
export function plainName(name: string): string {
  return name
    .split(/(\s)/u)
    .map((part) => (/^\s$/u.test(part) ? ' ' : plain(part, part.length)))
    .join('')
}

/** `text` as plain words on one line, as the daemon cleans a label: control and invisible format characters (terminal
 * escapes, bidirectional controls, zero-width and tag characters) go, white space runs become one space, marks past
 * four on a letter go; every script and emoji stays, an emoji's joiner included. Cut to `max` characters with "…". */
export function plain(text: string, max: number): string {
  const cs = Array.from(text)
  const out: string[] = []
  let space = false
  let marks = 0
  for (let i = 0; i < cs.length && out.length <= max; i++) {
    const c = cs[i]!
    if (c === '\u200D') {
      if (PICTOGRAPH.test(cs[i - 1] ?? '') && PICTOGRAPH.test(cs[i + 1] ?? '')) out.push(c)
      continue
    }
    if (/\s/u.test(c)) {
      space = out.length > 0
      continue
    }
    if (/[\p{Cc}\p{Cf}]/u.test(c)) continue
    if (/\p{M}/u.test(c)) {
      if (++marks > MAX_MARKS) continue
    } else marks = 0
    if (space) out.push(' ')
    space = false
    out.push(c)
  }
  return out.length > max ? `${out.slice(0, max - 1).join('')}…` : out.join('')
}

/** A dialog of the window's own, asked for by any part of it; one is open at a time. */
export type Ask =
  | { kind: 'find' | 'switcher' | 'openProject' | 'share' }
  /** "Command…"; `side`: what it starts opens in that panel. */
  | { kind: 'command'; side?: Zone }
  | { kind: 'rename'; item: LayoutItem }
  | { kind: 'close'; terminals: number[] }
  /** Closing a plugin view when the person asked to be asked before every close. */
  | { kind: 'closeViewAsk'; placement: number }
  /** A room's ✕: end the room, or only hide it. */
  | { kind: 'closeRoom'; room: number }
  /** "End this room…": its pane stays. */
  | { kind: 'endRoom'; room: number }
  /** "Open with…": an open file, by its pane and the generation asked about, or the one a command's terminal has, or
   * one of a project by its path. */
  | { kind: 'openWith'; file: { id: number; generation: number } | { terminal: number } | { project: string; path: string } }
  | { kind: 'palette'; rows: readonly PaletteRow[] }
  | { kind: 'pluginButtons'; terminal: number }
  /** A view's page says it has changes not saved, and someone closes it: the daemon asks this window. */
  | { kind: 'closeView'; placement: number; ask: number }
  /** A plugin wants something in the Trash. `answer` counts once, and "no" when another dialog takes the place. */
  | { kind: 'trash'; ask: TrashAskData; answer: (yes: boolean) => void }

/** One main window: what its parts read, and what they do through it. */
export interface Win {
  project: ProjectInfo | null
  layout: Layout
  /** The project's terminals, by id. */
  tabs: ReadonlyMap<number, TabInfo>
  /** The project's plugin views, by placement. */
  views: ReadonlyMap<number, ViewInfo>
  /** The project's pages of the Browser, by id. */
  pages: ReadonlyMap<number, PageInfo>
  /** The project's rooms, by id (none for a guest). */
  rooms: ReadonlyMap<number, RoomInfo>
  /** The project's open files, by id; a guest’s say only that one is open. */
  files: ReadonlyMap<number, FileInfo>
  /** Tabs an agent opened or went to that were not on show here since, by key (shown.ts). */
  news: ReadonlySet<string>
  /** This window's own selection in the layout; nothing in it is sent. */
  view: ClientView
  guest: boolean
  /** What the left, bottom and right panels show in this window. */
  panels: PanelState
  /** The same, to change it; null for a guest. */
  panelStore: PanelStore | null
  actions: Actions
  ask(d: Ask): void
  notice(text: string, opts?: { error?: boolean }): void
}

export const WinContext = createContext<Win | null>(null)

export function useWin(): Win {
  const win = useContext(WinContext)
  if (!win) throw new Error('useWin outside the main window')
  return win
}

const never = () => () => {}

/** The terminal whose tab this window shows (`ClientView.shownTab`), for a room's mark and for the pages that may know it;
 * null when no terminal's is, and outside a project's window (the settings). */
export function useShownTab(): number | null {
  const view = useContext(WinContext)?.view
  return useSyncExternalStore(view?.onChange ?? never, () => view?.shownTab ?? null)
}

/**
 * The one tab the window shows today, as its address names it, the tab just opened here (marked in the tab list), and
 * a person's pick of a tab: shown, with the keys. The view's selection takes this over once the tab row draws it.
 */
export interface Here {
  tab: TabInfo | null
  fresh: number | null
  /** A terminal's tab, a plugin view's (`{ view }`), a page's (`{ page }`), a room's or a file's. */
  pick(project: string, leaf: Leaf): void
}

export const HereContext = createContext<Here | null>(null)

export function useHere(): Here {
  const here = useContext(HereContext)
  if (!here) throw new Error('useHere outside the main window')
  return here
}
