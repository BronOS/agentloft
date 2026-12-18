// What every screen reads: the session (to call the daemon), the model, and the look. The main window adds its own:
// its project, layout and view, the calls it makes, and the dialogs it asks for.

import type { Layout, LayoutItem, Leaf, ProjectInfo, TabInfo, ViewInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { createContext, useContext } from 'react'
import type { Look } from './look.ts'
import type { Actions } from './main/actions.ts'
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
  if (e instanceof Error) return e.message.replace(/^\w+: /, '')
  return String(e)
}

/** A dialog of the window's own, asked for by any part of it; one is open at a time. */
export type Ask =
  | { kind: 'find' | 'switcher' | 'openProject' | 'command' | 'share' }
  | { kind: 'rename'; item: LayoutItem }
  | { kind: 'close'; terminals: number[] }
  | { kind: 'palette'; rows: readonly PaletteRow[] }
  | { kind: 'pluginButtons'; terminal: number }
  /** A view's page says it has changes not saved, and someone closes it: the daemon asks this window. */
  | { kind: 'closeView'; placement: number; ask: number }

/** One main window: what its parts read, and what they do through it. */
export interface Win {
  project: ProjectInfo | null
  layout: Layout
  /** The project's terminals, by id. */
  tabs: ReadonlyMap<number, TabInfo>
  /** The project's plugin views, by placement. */
  views: ReadonlyMap<number, ViewInfo>
  /** This window's own selection in the layout; nothing in it is sent. */
  view: ClientView
  guest: boolean
  /** The left, bottom and right panels, open or hidden in this window. */
  panels: Record<Zone, boolean>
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

/**
 * The one tab the window shows today, as its address names it, the tab just opened here (marked in the tab list), and
 * a person's pick of a tab: shown, with the keys. The view's selection takes this over once the tab row draws it.
 */
export interface Here {
  tab: TabInfo | null
  fresh: number | null
  /** A terminal's tab, or a plugin view's (`{ view }`). */
  pick(project: string, leaf: Leaf): void
}

export const HereContext = createContext<Here | null>(null)

export function useHere(): Here {
  const here = useContext(HereContext)
  if (!here) throw new Error('useHere outside the main window')
  return here
}
