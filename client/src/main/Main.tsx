// The main window: a shell with slots. It holds what the window knows (its project, layout and view) and does (its
// actions), and each part draws in a file of its own: the bar, the centre, the panels, the overlays and the dialogs.
// The guest view is the same window with less: no rail, no + menu, no settings, the project button disabled.

import type { CommandHandlers } from '@agentloft/sdk/commands.ts'
import type { Layout, ProjectId, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createView, type ClientView } from '@agentloft/sdk/view.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { HereContext, useApp, WinContext, type Ask, type Here, type Win } from '../context.ts'
import { listen, setWhere } from '../keys.ts'
import { navigate } from '../router.ts'
import { focus } from '../terminal/focus.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { toast, Toasts } from '../ui/toast.tsx'
import { createActions, projectWindow, type ActionDeps, type Actions } from './actions.ts'
import { Bar, SideContext, useSidePanel } from './Bar.tsx'
import { Centre } from './Centre.tsx'
import { askDialog, DialogHost } from './DialogHost.tsx'
import { openEntryByKey, overlayCommands, Overlays } from './Overlays.tsx'
import { panelCommands, Panels } from './Panels.tsx'
import { loadRestore, type Restore } from './sizes.ts'
import { guestSelection, selection } from './tabs.ts'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [] }

const notice = (text: string, opts?: { error?: boolean }) => toast(text, opts ?? {})

/** A window's view of one project's layout, and the way to hand it each new layout. */
function viewOf(first: Layout, start: number | null, restore?: Restore): { view: ClientView; set(l: Layout): void } {
  let layout = first
  const listeners = new Set<() => void>()
  const view = createView({
    layout: () => layout,
    onLayout: (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    start,
    ...(restore ? { restore } : {}),
    moved: () => {},
  })
  return {
    view,
    set(l) {
      if (l === layout) return
      layout = l
      for (const cb of listeners) cb()
    },
  }
}

export function Main({ route }: { route: { project?: string; terminal?: number } }) {
  const app = useApp()
  const { session, model, guest } = app
  // A guest sees the one project shared with it, whether or not the host has it open.
  const { project, tab } = guest ? guestSelection(model, route.terminal) : selection(model, route)
  const tabs = useMemo(() => (project ? (model.tabs[project.id] ?? []) : []), [project, model.tabs])
  const layout = (project && model.layouts[project.id]?.layout) || EMPTY
  const side = useSidePanel()
  const [panels, setPanels] = useState<Record<'bottom' | 'right', boolean>>({ bottom: false, right: false })
  const [fresh, setFresh] = useState<number | null>(null)

  const go = (p: string | undefined, terminal?: number) => {
    side.setDrawer(() => false)
    navigate(guest ? { page: 'guest', ...(terminal === undefined ? {} : { terminal }) } : { page: 'main', ...(p ? { project: p } : {}), ...(terminal === undefined ? {} : { terminal }) })
  }

  /** A tab this page just opened and switched to, and the tab the person was on: if the new tab closes by itself
   * before the person goes anywhere else (a command that exits at once), the view goes back there. */
  const cameFrom = useRef<{ opened: number; from: number } | null>(null)

  /** A tab picked by a person (the tab list, the finder): shown, with the keys going to it. */
  const pick = (projectId: string, terminal: number) => {
    cameFrom.current = null
    go(projectId, terminal)
    focusTerminal(terminal)
  }

  // What the actions read when they run: the window as it is then, not as it was drawn.
  const now = useRef({ project, model, tab, go, pick })
  useEffect(() => {
    now.current = { project, model, tab, go, pick }
  })

  // Read when an action runs, never while drawing: the actions are made once, for the window's life.
  const deps: ActionDeps = {
    call: (method, params) => session.call(method, params),
    project: () => now.current.project,
    model: () => now.current.model,
    shown: () => now.current.tab?.terminal ?? null,
    notice,
    ask: askDialog,
    panel: (which, open) => setPanels((p) => ({ ...p, [which]: open ?? !p[which] })),
    opened: (terminal) => {
      const { project: p, tab: from, model: m } = now.current
      setFresh(terminal)
      if (!p || !(m.settings?.switchToOpened ?? true)) return
      cameFrom.current = from ? { opened: terminal, from: from.terminal } : null
      now.current.go(p.id, terminal)
      focusTerminal(terminal)
    },
    closed: (terminal, next) => {
      const { project: p, tab: shown, pick: pickNow, go: goNow } = now.current
      // Closed here: the shown tab gives way to the next one, with the keys; closing another tab leaves the keys
      // with the shown one.
      if (terminal !== shown?.terminal) {
        if (shown) focusTerminal(shown.terminal)
      } else if (p && next !== null) pickNow(p.id, next)
      else goNow(p?.id)
    },
    openProject: (id: ProjectId, newWindow: boolean) => (newWindow ? projectWindow(id) : now.current.go(id)),
  }
  // oxlint-disable-next-line react/refs -- the deps read the refs when an action runs, never while drawing
  const [actions] = useState<Actions>(() => createActions(deps))

  // The tab on screen went away without a close from here (its program exited and the tab closes then, or another
  // window closed it): the next tab below, else above, is shown in its place. The keys are the focus controller's: they
  // follow only when the program ended by itself; closed from elsewhere, they stay off until a person's act.
  const before = useRef({ project: project?.id, tabs, shown: tab?.terminal })
  useEffect(() => {
    const { project: then, tabs: was, shown } = before.current
    before.current = { project: project?.id, tabs, shown: tab?.terminal }
    // The person moved on from the tab just opened: its closing no longer means going back.
    if (cameFrom.current && tab && tab.terminal !== cameFrom.current.opened && shown === cameFrom.current.opened && tabs.some((t) => t.terminal === shown))
      cameFrom.current = null
    if (project && then === project.id && shown !== undefined && !tabs.some((t) => t.terminal === shown)) {
      const at = was.findIndex((t) => t.terminal === shown)
      const still = (t: TabInfo) => tabs.some((x) => x.terminal === t.terminal)
      const back = cameFrom.current?.opened === shown ? tabs.find((t) => t.terminal === cameFrom.current?.from) : undefined
      const next = back ?? was.slice(at + 1).find(still) ?? was.slice(0, Math.max(at, 0)).toReversed().find(still)
      const gone = was[at]
      const closed = gone?.state.kind === 'exited' ? gone.state.closed : null
      if (next) go(project.id, next.terminal)
      focus.ended(shown, next?.terminal ?? null, closed)
    }
  })

  // This window's own view of the layout: one per project, told each new layout, and shown what the address names.
  const projectId = project?.id ?? null
  const [viewed, setViewed] = useState(() => ({ project: projectId, ...viewOf(layout, tab?.terminal ?? null, projectId ? loadRestore(projectId) : undefined) }))
  if (viewed.project !== projectId)
    setViewed({ project: projectId, ...viewOf(layout, tab?.terminal ?? null, projectId ? loadRestore(projectId) : undefined) })
  useEffect(() => viewed.set(layout), [viewed, layout])
  useEffect(() => {
    if (tab) viewed.view.show(tab.terminal)
  }, [viewed, tab])

  const step = (by: number) => {
    if (!tabs.length) return
    const at = tabs.findIndex((t) => t.terminal === tab?.terminal)
    const next = tabs[(at + by + tabs.length) % tabs.length]!
    go(project?.id, next.terminal)
  }

  const handlers = useRef<CommandHandlers>(NONE)
  const byKey = useRef<(entry: string) => void>(() => {})
  useEffect(() => listen(() => handlers.current, (entry) => byKey.current(entry)), [])
  useEffect(() => setWhere({ project: project?.id ?? null }), [project?.id])

  // The keys a browser's column of the table has not: ⌃Tab walks the tabs, ⌘B shows or hides the tab list.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cmd = isMac ? e.metaKey : e.ctrlKey
      if (document.querySelector('dialog[open]')) return
      const key = e.key.toLowerCase()
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        step(e.shiftKey ? -1 : 1)
      } else if (!guest && cmd && !e.shiftKey && key === 'b') {
        e.preventDefault()
        side.setLeft((l) => !l)
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  useEffect(() => {
    document.title = project ? `${tab ? `${tab.title} — ` : ''}${project.name}${guest ? ' (guest)' : ''} — agentloft` : 'agentloft'
  }, [project, tab, guest])

  const byId = useMemo(() => new Map(tabs.map((t) => [t.terminal, t])), [tabs])
  const win: Win = {
    project,
    layout,
    tabs: byId,
    view: viewed.view,
    guest,
    panels,
    actions,
    ask: (d: Ask) => askDialog(d),
    notice,
  }
  // The app's keys, from the command table; only those the window has act yet, the rest go on to the terminal.
  useEffect(() => {
    handlers.current = {
      ...NONE,
      ...panelCommands(win),
      ...overlayCommands(win),
      searchTabs: () => askDialog({ kind: 'find' }),
      nextTab: () => step(1),
      previousTab: () => step(-1),
      settings: guest ? null : () => navigate({ page: 'settings' }),
    }
    byKey.current = (entry) => openEntryByKey(win, entry, model.settings?.newTabMenu ?? [])
  })
  const here: Here = { tab, fresh, pick }

  return (
    <WinContext.Provider value={win}>
      <HereContext.Provider value={here}>
        <SideContext.Provider value={side}>
          <div
            className={`window${side.drawer ? ' drawer-open' : ''}`}
            data-left={side.left ? 'open' : 'closed'}
            data-guest={guest ? '' : undefined}
          >
            <Bar />
            <Centre />
            <Panels />
            <Overlays />
            <DialogHost />
            <Toasts />
          </div>
        </SideContext.Provider>
      </HereContext.Provider>
    </WinContext.Provider>
  )
}

/** Every command off: a window turns on those it has. */
const NONE: CommandHandlers = {
  newTab: null,
  newTabMenu: null,
  closeTab: null,
  nextTab: null,
  previousTab: null,
  searchTabs: null,
  project1: null,
  project2: null,
  project3: null,
  project4: null,
  project5: null,
  project6: null,
  project7: null,
  project8: null,
  project9: null,
  splitRight: null,
  splitDown: null,
  focusLeft: null,
  focusRight: null,
  focusUp: null,
  focusDown: null,
  bottomPanel: null,
  rightPanel: null,
  overlays: null,
  settings: null,
  openProject: null,
}
