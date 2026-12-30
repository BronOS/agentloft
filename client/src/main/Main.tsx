// The main window: a shell with slots. It holds what the window knows (its project, layout and view) and does (its
// actions), and each part draws in a file of its own: the bar, the centre, the panels, the overlays and the dialogs.
// The guest view is the same window with less: no + menu, no menus, no panels, the project button disabled.

import { appWindow } from '@agentloft/sdk/bridge.ts'
import type { ClientSettings } from '@agentloft/sdk/client-settings.ts'
import type { CommandHandlers } from '@agentloft/sdk/commands.ts'
import type { Leaf, ProjectId, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { createView, type ClientView } from '@agentloft/sdk/view.ts'
import { leafKey, panes, topOf, topOfView, pagesOf, roomsOf, topOfPage, topOfRoom, filesOf, topOfFile } from '@agentloft/sdk/layout.ts'
import { focusRoom } from '../rooms/RoomPane.tsx'
import { held } from '../files/held.ts'
import { loadOwners } from '../files/FilePane.tsx'
import { focusFile, typesIn } from '../files/keys.ts'
import { fileName, ownOf } from '../files/names.ts'
import { cameSince, drawnIn, markable, newsOf, nextNews, NO_NEWS, opensOf, type News } from '../files/news.ts'
import { focusWebPage, PageHostsContext, PageLayer, windowPages } from '../browser/PageHost.tsx'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { HereContext, useApp, why, WinContext, type Ask, type Here, type Win } from '../context.ts'
import { listen, setWhere, type PluginKeyRun } from '../keys.ts'
import { own, useOwn } from '../own.ts'
import { currentRoute, navigate } from '../router.ts'
import { focus } from '../terminal/focus.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { toast, Toasts } from '../ui/toast.tsx'
import { SendHost } from '../agents/SendHost.tsx'
import { WindowNeedsYou } from '../agents/WindowNeedsYou.tsx'
import { ToastLayer } from './ToastLayer.tsx'
import { entriesFor } from './entries.ts'
import { useAgents } from './agents.ts'
import { firstReady } from '../agents/menuAgents.ts'
import { readiness } from '../agents/readiness.ts'
import type { SendKind } from '../agents/SendPanel.tsx'
import { createActions, filesClosing, openOwn, projectWindow, type ActionDeps, type Actions } from './actions.ts'
import { Bar, tabCommands } from './Bar.tsx'
import { Centre } from './Centre.tsx'
import { paletteActions, pressParams, type Shown } from '../plugins/actions.ts'
import { download, reveal as revealFile, saveCopy } from '../files/system.ts'
import { takeWanted } from '../plugins/wanted.ts'
import { noticeHere, PluginNoticeList, PluginNotices, runEffect, type FileEffects, type Reveal } from '../plugins/notices.tsx'
import { coreRows, pluginRows } from '../plugins/Palette.tsx'
import { Hosts } from '../plugins/frames.ts'
import { acts } from '../plugins/gesture.ts'
import { focusPage, HostsContext, ViewLayer, windowPlacements } from '../plugins/ViewHost.tsx'
import { askDialog, DialogHost, endCloseQuestion, endTrashQuestion } from './DialogHost.tsx'
import { hideOverlays, openEntryByKey, overlayCommands, Overlays, raiseCommand, raiseFile, showTopFile, showView } from './Overlays.tsx'
import { panelCommands, Panels, typingIn } from './Panels.tsx'
import { coversAll, createPanelStore, NO_PANEL_STATE, overCentre, type PanelStore } from './panelStore.ts'
import { listsOf, sideOf } from './shown.ts'
import { loadRestore, type Restore } from './sizes.ts'
import { useViewState } from './TabRow.tsx'
import { guestSelection, leaves, openProjects, selection, successorOf, viewName } from './tabs.ts'
import { inRow, shownBy, trailOf, wentTo } from './trail.ts'
import { giveBack, uncover } from './covered.ts'

const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }

const never = () => () => {}

const notice = (text: string, opts?: { error?: boolean }) => toast(text, opts ?? {})

/** How much of the window the centre keeps, as this client's settings say. */
const leastOf = (s: ClientSettings) => ({ on: s.panelsMakeRoom, width: s.centreWidth, height: s.centreHeight })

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

export function Main({ route: asked }: { route: { project?: string; terminal?: number; view?: number; web?: number; room?: number; file?: number } }) {
  const app = useApp()
  const { session, model, guest } = app
  const agents = useAgents()
  // A guest sees the one project shared with it, whether or not the host has it open.
  const askedProject = guest ? null : selection(model, asked).project
  const askedLayout = askedProject && model.layouts[askedProject.id]?.layout
  // The address may name no tab (a window that opens), or one that is gone: the person is back where they were before.
  const route = askedProject && askedLayout ? { project: askedProject.id, ...shownBy(asked, askedLayout, trailOf(askedProject.id, guest)) } : asked
  const { project, tab } = guest ? guestSelection(model, route.terminal, route.view, route.web, route.file) : selection(model, route)
  const tabs = useMemo(() => (project ? (model.tabs[project.id] ?? []) : []), [project, model.tabs])
  const layout = (project && model.layouts[project.id]?.layout) || EMPTY
  const [fresh, setFresh] = useState<number | null>(null)
  /** The panels of each project this window showed (ADR 0053), made when first asked for. */
  const [stores] = useState(() => new Map<string, PanelStore>())
  const panelsOf = (id: string, focused: number | null = null): PanelStore => {
    const had = stores.get(id)
    if (had) return had
    // Until it is measured (below), as large as the page, with its title row and its tabs.
    const size = { width: innerWidth, height: innerHeight, head: 74 }
    const made = createPanelStore({ project: id, focused: focused === null ? null : `t${focused}`, size, least: leastOf(own()) })
    stores.set(id, made)
    return made
  }
  /** This project's panels, for what runs between two drawings; null for a guest. */
  const panelStore = useRef<PanelStore | null>(null)
  /** This project's view, for the same. */
  const viewNow = useRef<ClientView | null>(null)

  const go = (p: string | undefined, terminal?: number) => {
    navigate(guest ? { page: 'guest', ...(terminal === undefined ? {} : { terminal }) } : { page: 'main', ...(p ? { project: p } : {}), ...(terminal === undefined ? {} : { terminal }) })
  }
  /** Shows a plugin view's tab: the address names it, as it names a terminal's. */
  const goView = (p: string, view: number) => navigate(guest ? { page: 'guest', view } : { page: 'main', project: p, view })

  /** Shows a page's tab of the Browser. */
  const goPage = (p: string, web: number) => navigate(guest ? { page: 'guest', web } : { page: 'main', project: p, web })

  /** Shows an open file's tab. */
  const goFile = (p: string, file: number) => navigate(guest ? { page: 'guest', file } : { page: 'main', project: p, file })

  /** Whether a panel holds this pane. */
  const inPanel = (projectId: string, leaf: Leaf): boolean => {
    const { model: m } = now.current
    const l = m.layouts[projectId]?.layout
    return !guest && !!l && sideOf(listsOf(l, new Map((m.tabs[projectId] ?? []).map((t) => [t.terminal, t]))), leafKey(leaf)) !== null
  }
  /** Puts a tab on show, with the keys going to it unless they stay where they are. */
  const show = (projectId: string, leaf: Leaf, keys: boolean) => {
    // One of a panel is shown there, too.
    if (inPanel(projectId, leaf)) panelsOf(projectId).show(leafKey(leaf))
    if (typeof leaf === 'number') {
      go(projectId, leaf)
      if (keys) focusTerminal(leaf)
    } else if ('view' in leaf) goView(projectId, leaf.view)
    else if ('page' in leaf) goPage(projectId, leaf.page)
    else if ('room' in leaf) navigate({ page: 'main', project: projectId, room: leaf.room })
    else {
      goFile(projectId, leaf.file)
      if (keys) focusFile(leaf.file)
    }
  }
  /** A tab picked by a person (the tab row, the list of all tabs, the switcher): shown, with the keys. On a phone the panel that
   * covers the centre goes away for it. */
  const pick = (projectId: string, leaf: Leaf) => {
    const went = !inPanel(projectId, leaf) && uncover(stores.get(projectId))
    show(projectId, leaf, true)
    // Whatever had the keys went with the panel: a page, a view or a room gets them too.
    if (!went || typeof leaf === 'number') return
    if ('view' in leaf) focusPage(leaf.view)
    else if ('page' in leaf) focusWebPage(leaf.page)
    else if ('room' in leaf) focusRoom(leaf.room)
  }
  /** What takes the place of a tab this window's person closed: they picked the close, not this one, so a panel over the
   * centre stays, and one that covers all of it keeps the keys. */
  const giveWay = (projectId: string, leaf: Leaf, keys = true) => {
    const covered = panelStore.current !== null && coversAll(panelStore.current.state)
    show(projectId, leaf, keys && !covered)
    if (keys && covered) giveBack(panelStore.current, null)
  }

  /** The layout now and the one before, so a terminal just gone from it still has a place to give way from. */
  const seen = useRef({ now: layout, was: layout })
  /** The view's shown members as they are now. */
  const shownNow = useRef<Readonly<Record<string, string>>>({})
  useEffect(() => {
    if (seen.current.now !== layout) seen.current = { now: layout, was: seen.current.now }
  }, [layout])
  /** What takes a terminal's place in the tab row: the tab the person came from, else its neighbour (`successorOf`). */
  const placeOf = (terminal: number): Leaf | null => {
    const { now: l, was } = seen.current
    const p = now.current.project
    const came = p ? trailOf(p.id, guest).filter((key) => l.main.some((t) => leaves(t).some((x) => leafKey(x) === key))) : []
    return successorOf(topOf(l, terminal) ? l : was, terminal, shownNow.current, came)
  }

  // What the actions read when they run: the window as it is then, not as it was drawn.
  const now = useRef({ project, model, tab, go, pick, giveWay })
  useEffect(() => {
    now.current = { project, model, tab, go, pick, giveWay }
  })

  /** A terminal this window opened and has not yet seen placed: it gets the address once the layout puts it in the
   * tab row, and is let go once the layout puts it anywhere else. */
  const waiting = useRef<{ terminal: number; project: string } | null>(null)
  const placedNow = (l: Layout) => {
    const w = waiting.current
    if (!w) return
    if (topOf(l, w.terminal)) {
      waiting.current = null
      uncover(panelStore.current)
      now.current.go(w.project, w.terminal)
      focusTerminal(w.terminal)
    } else if ([...l.left, ...l.right, ...l.bottom, ...l.overlays].some((i) => panes(i).includes(w.terminal))) {
      waiting.current = null
      // Opened into a panel: it is shown there.
      if ([...l.left, ...l.right, ...l.bottom].some((i) => panes(i).includes(w.terminal))) {
        panelStore.current?.show(`t${w.terminal}`)
        focusTerminal(w.terminal)
      }
    }
  }
  /** The terminal of the person's command for a file: shown where it is, whatever new tabs do. */
  const showCommand = (terminal: number) => {
    const { project: p } = now.current
    if (!p) return
    waiting.current = { terminal, project: p.id }
    placedNow(seen.current.now)
  }
  const commandNow = useRef(showCommand)
  useEffect(() => void (commandNow.current = showCommand))
  /** A page this window opened or moved, until the layout holds it: then it is shown there, with the keys. */
  const waitingPage = useRef<number | null>(null)
  const pagePlaced = (l: Layout) => {
    const page = waitingPage.current
    const p = now.current.project
    if (page === null || !p) return
    const side = [...l.left, ...l.bottom, ...l.right].some((d) => pagesOf(d).includes(page))
    // One of a document's links, in an overlay, would open behind it.
    if (topOfPage(l, page) || side) hideOverlays()
    if (topOfPage(l, page)) now.current.pick(p.id, { page })
    else if (side) panelStore.current?.show(`w${page}`)
    else if (!l.overlays.some((o) => pagesOf(o).includes(page))) return
    waitingPage.current = null
    // An overlay's keys are the stack's to give.
    if (topOfPage(l, page) || side) focusWebPage(page)
  }
  /** As `waitingPage`, for a room. */
  const waitingRoom = useRef<number | null>(null)
  const roomPlaced = (l: Layout) => {
    const room = waitingRoom.current
    const p = now.current.project
    if (room === null || !p) return
    const side = [...l.left, ...l.bottom, ...l.right].some((d) => roomsOf(d).includes(room))
    if (topOfRoom(l, room)) now.current.pick(p.id, { room })
    else if (side) panelStore.current?.show(`r${room}`)
    else if (!l.overlays.some((o) => roomsOf(o).includes(room))) return
    waitingRoom.current = null
    if (topOfRoom(l, room) || side) focusRoom(room)
  }
  /** As `waitingPage`, for an open file. */
  const waitingFile = useRef<number | null>(null)
  /** The keys stay where they are: a plugin's page only gives a look at it, and the person goes on there. */
  const waitingKeys = useRef(true)
  /** Whether it is shown for the person's own act; else it came back by itself, for the text typed in it. */
  const waitingAct = useRef(true)
  const filePlaced = (l: Layout) => {
    const file = waitingFile.current
    const p = now.current.project
    if (file === null || !p) return
    const side = [...l.left, ...l.bottom, ...l.right].some((d) => filesOf(d).includes(file))
    const keys = waitingKeys.current
    // As `pagePlaced`; a look at it, or one that came back by itself, takes nothing out of sight.
    if (keys && waitingAct.current && (topOfFile(l, file) || side)) hideOverlays()
    if (topOfFile(l, file)) {
      if (!waitingAct.current) now.current.giveWay(p.id, { file })
      // A look is one as well: on a phone what gives it covers the file, so it goes away and the file has the keys.
      else if (keys || uncover(panelStore.current)) now.current.pick(p.id, { file })
      else goFile(p.id, file)
    } else if (side) panelStore.current?.show(`f${file}`)
    else if (!l.overlays.some((o) => filesOf(o).includes(file))) return
    else if (keys) {
      const f = now.current.model.files[file]
      // Open under another overlay, maybe the very one with the link: it comes up.
      if (f && !filesOf(l.overlays.at(-1)!).includes(file)) raiseFile(f, l.overlays)
      else showTopFile(file)
    }
    waitingFile.current = null
    if (side && keys) focusFile(file)
  }
  // A file the window opened again for the text typed in it, or one from the person's shell, in the project on show.
  useEffect(() => {
    held.show = (p, file, act = false) => {
      if (now.current.project?.id !== p) return
      waitingKeys.current = true
      waitingAct.current = act
      waitingFile.current = file
      filePlaced(seen.current.now)
    }
    return () => void (held.show = null)
  })
  /** As `waitingPage`, for a plugin's view asked for in Settings. */
  const waitingView = useRef<number | null>(null)
  const viewPlaced = (l: Layout) => {
    const p = now.current.project
    if (!p || guest) return
    const at = (waitingView.current = takeWanted(p.id) ?? waitingView.current)
    if (at === null) return
    if (topOfView(l, at)) now.current.pick(p.id, { view: at })
    else if ([...l.left, ...l.right, ...l.bottom].some((d) => 'placement' in d && d.placement === at)) panelStore.current?.show(`v${at}`)
    else if (l.overlays.some((o) => 'placement' in o && o.placement === at)) showView(at, true)
    else return
    waitingView.current = null
  }
  // Every drawing: cheap, and a no-op once the terminal or the page is placed.
  useEffect(() => {
    placedNow(layout)
    pagePlaced(layout)
    roomPlaced(layout)
    filePlaced(layout)
    viewPlaced(layout)
  })

  // A page or a room someone else opened into a panel (an agent, mostly) shows there; the keys stay where they are, and so
  // does what the person types in: the new one is marked then. A page loaded again shows too, but a panel the person hid
  // stays hidden.
  const known = useRef<{ project: string | undefined; loads: ReadonlyMap<number, number>; rooms: ReadonlySet<string> }>({ project: undefined, loads: new Map(), rooms: new Set() })
  useEffect(() => {
    const was = known.current
    const loads = new Map<number, number>()
    for (const side of ['left', 'bottom', 'right'] as const)
      for (const page of layout[side].flatMap(pagesOf)) {
        const at = model.pages[page]?.loads ?? 0
        loads.set(page, at)
        if (guest || was.project !== project?.id) continue
        const before = was.loads.get(page)
        if (before === undefined || (before !== at && model.pages[page]?.openedBy != null)) panelStore.current?.quiet(`w${page}`, { open: before === undefined, typing: typingIn })
      }
    const rooms = new Set((['left', 'bottom', 'right'] as const).flatMap((side) => layout[side].flatMap((d) => roomsOf(d).map((r) => `${side}/${r}`))))
    for (const at of rooms) {
      if (guest || was.project !== project?.id || was.rooms.has(at)) continue
      panelStore.current?.quiet(`r${at.split('/')[1]}`, { open: true, typing: typingIn })
    }
    known.current = { project: project?.id, loads, rooms }
  })

  // Read when an action runs, never while drawing: the actions are made once, for the window's life.
  const deps: ActionDeps = {
    call: (method, params) => session.call(method, params),
    project: () => now.current.project,
    model: () => now.current.model,
    shown: () => now.current.tab?.terminal ?? null,
    notice,
    ask: askDialog,
    panels: () => panelStore.current,
    opened: (terminal) => {
      const { project: p, model: m } = now.current
      setFresh(terminal)
      if (!p || !(m.settings?.switchToOpened ?? true)) return
      // Only a terminal placed in the tab row gets the address; one opened into a panel or an overlay stays there.
      // The layout that places it may come before or after the open's answer.
      waiting.current = { terminal, project: p.id }
      placedNow(seen.current.now)
    },
    openedCommand: (terminal) => {
      setFresh(terminal)
      const { project: p, model: m } = now.current
      const t = p && m.tabs[p.id]?.find((x) => x.terminal === terminal)
      if (!t || !raiseCommand(t, seen.current.now.overlays)) showCommand(terminal)
    },
    openedPage: (page) => {
      waitingPage.current = page
      pagePlaced(seen.current.now)
    },
    openedRoom: (room) => {
      waitingRoom.current = room
      roomPlaced(seen.current.now)
    },
    openedFile: (file, keys = true) => {
      waitingKeys.current = keys
      waitingAct.current = true
      waitingFile.current = file
      filePlaced(seen.current.now)
    },
    closed: (terminal, next, wentOn) => {
      const { project: p, tab: shown, giveWay: giveWayNow, go: goNow } = now.current
      // Closed here: the shown tab gives way to the next one, with the keys; closing another tab leaves the keys
      // with the terminal that had them (in a panel, or a split's pane), else with the shown one. A person who has gone on
      // to another control meanwhile keeps the keys there.
      if (wentOn && focus.terminal === terminal) focus.off()
      if (terminal !== shown?.terminal) {
        if (wentOn) return
        const had = focus.terminal
        if (had !== null && had !== terminal) focusTerminal(had)
        else if (shown) giveBack(panelStore.current, shown.terminal)
      } else if (p && next !== null) giveWayNow(p.id, placeOf(terminal) ?? next, !wentOn)
      else goNow(p?.id)
    },
    openProject: (id: ProjectId, newWindow: boolean) => {
      if (newWindow) return projectWindow(id)
      openOwn({ project: id }, now.current.project?.id ?? null, () => now.current.go(id)).catch((e: unknown) => notice(`The project did not open: ${why(e)}`, { error: true }))
    },
    showTab: (id: ProjectId, terminal: number) =>
      void openOwn({ project: id, terminal }, now.current.project?.id ?? null, () => now.current.pick(id, terminal)).catch((e: unknown) =>
        notice(`The tab was not shown: ${why(e)}`, { error: true }),
      ),
  }
  // oxlint-disable-next-line react/refs -- the deps read the refs when an action runs, never while drawing
  const [actions] = useState<Actions>(() => createActions(deps))

  // This window's project was closed and it is the app's last window: it shows the next open project, and its address
  // names it, so main knows the window as that project's.
  useEffect(
    () =>
      appWindow?.onProjectClosed((closed) => {
        const next = openProjects(now.current.model).find((p) => p.id !== closed)
        navigate({ page: 'main', ...(next ? { project: next.id } : {}) }, { replace: true })
      }),
    [],
  )

  // Back and Forward are the person's own act too: the tab they go to is seen on a phone.
  useEffect(() => {
    const onPop = () => {
      const to = currentRoute()
      const store = to.page === 'main' && to.project ? stores.get(to.project) : undefined
      // As Esc puts it away: the keys that were in the panel go to that tab.
      if (store && coversAll(store.state)) store.putAway()
    }
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [stores])

  // Another window showed one of this project's tabs here (Search all tabs…): main brought this window forward.
  useEffect(
    () =>
      appWindow?.onShow((terminal) => {
        const p = now.current.project
        if (p && (now.current.model.tabs[p.id] ?? []).some((t) => t.terminal === terminal)) now.current.pick(p.id, terminal)
      }),
    [],
  )

  // The tab on screen went away without a close from here (its program exited and the tab closes then, or another
  // window closed it): the tab the person came from is shown in its place, else a neighbour. The keys are the focus controller's: they
  // follow only when the program ended by itself; closed from elsewhere, they stay off until a person's act.
  const before = useRef({ project: project?.id, tabs, shown: tab?.terminal })
  useEffect(() => {
    const { project: then, tabs: was, shown } = before.current
    before.current = { project: project?.id, tabs, shown: tab?.terminal }
    if (project && then === project.id && shown !== undefined && !tabs.some((t) => t.terminal === shown)) {
      const at = was.findIndex((t) => t.terminal === shown)
      const still = (t: TabInfo) => tabs.some((x) => x.terminal === t.terminal)
      const place = placeOf(shown)
      const lone = place !== null && typeof place !== 'number' && inRow(layout, place) ? place : null
      const next = lone ? undefined : tabs.find((t) => t.terminal === place) ?? was.slice(at + 1).find(still) ?? was.slice(0, Math.max(at, 0)).toReversed().find(still)
      const gone = was[at]
      const closed = gone?.state.kind === 'exited' ? gone.state.closed : null
      if (lone) show(project.id, lone, false)
      else if (next) go(project.id, next.terminal)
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
    viewNow.current = viewed.view
    shownNow.current = viewed.view.shown
    return viewed.view.onChange(() => (shownNow.current = viewed.view.shown))
  }, [viewed])
  const routeView = tab ? undefined : route.view
  const routePage = tab ? undefined : route.web
  const routeRoom = tab ? undefined : route.room
  const routeFile = tab ? undefined : route.file

  // The file on show left the tab row (closed here or elsewhere, moved out of it): another tab takes its place, as a
  // terminal's does, with the keys only when this window's person closed it.
  const fileBefore = useRef({ project: projectId, file: asked.file, layout })
  useEffect(() => {
    const was = fileBefore.current
    fileBefore.current = { project: projectId, file: asked.file, layout }
    if (!projectId || was.project !== projectId || was.file === undefined || was.file !== asked.file) return
    if (!topOfFile(was.layout, was.file) || topOfFile(layout, was.file)) return
    const here = filesClosing.delete(was.file)
    const next = successorOf(was.layout, { file: was.file }, viewed.view.shown, trailOf(projectId, guest))
    if (next === null) return go(projectId)
    if (here) return now.current.giveWay(projectId, next)
    if (typeof next === 'number') go(projectId, next)
    else if ('view' in next) goView(projectId, next.view)
    else if ('page' in next) goPage(projectId, next.page)
    else if ('file' in next) goFile(projectId, next.file)
    else navigate({ page: 'main', project: projectId, room: next.room })
  })

  // After those that go on from a tab that closed: the address names another one by then, and the next drawing shows that. The
  // tab drawn in between is nobody's pick, and what marks the tab on show would hear of it.
  const address = currentRoute()
  useEffect(() => {
    if (currentRoute() !== address) return
    if (tab) viewed.view.show(tab.terminal)
    else if (routePage !== undefined) viewed.view.showPage(routePage)
    else if (routeRoom !== undefined) viewed.view.showRoom(routeRoom)
    else if (routeFile !== undefined) viewed.view.showFile(routeFile)
    else if (routeView !== undefined) viewed.view.showView(routeView)
  }, [viewed, address, tab, routeView, routePage, routeRoom, routeFile])

  // Where the person is, for the way back. Not while the address names a tab that is gone: what is drawn then is on its way.
  useEffect(() => {
    if (currentRoute() !== address || !projectId) return
    const at: Leaf | null = tab ? tab.terminal : routePage !== undefined ? { page: routePage } : routeRoom !== undefined ? { room: routeRoom } : routeFile !== undefined ? { file: routeFile } : routeView !== undefined ? { view: routeView } : null
    if (at !== null && inRow(layout, at)) wentTo(projectId, at, guest)
  })

  const handlers = useRef<CommandHandlers>(NONE)
  const byKey = useRef<(entry: string) => void>(() => {})
  const byPluginKey = useRef<PluginKeyRun>(() => {})
  useEffect(
    () =>
      listen(
        () => handlers.current,
        (entry) => byKey.current(entry),
        (p) => byPluginKey.current(p),
      ),
    [],
  )
  useEffect(() => setWhere({ project: project?.id ?? null }), [project?.id])

  const openFile = tab || route.file === undefined ? undefined : model.files[route.file]
  const shownName = tab?.title ?? (openFile ? fileName(openFile) : undefined)
  useEffect(() => {
    document.title = project ? `${shownName ? `${shownName} — ` : ''}${project.name}${guest ? ' (guest)' : ''} — agentloft` : 'agentloft'
  }, [project, shownName, guest])

  const byId = useMemo(() => new Map(tabs.map((t) => [t.terminal, t])), [tabs])
  // What the panels show: this window's own, over the layout as it is now.
  const store = projectId && !guest ? panelsOf(projectId, viewed.view.focused) : null
  const kept = useSyncExternalStore(store?.subscribe ?? never, () => store?.state ?? null)
  const lists = useMemo(() => listsOf(layout, byId), [layout, byId])
  const rev = (projectId && model.layouts[projectId]?.rev) || 0
  const used = rev > 0 || layout.main.length > 0
  const panels = useMemo(() => (store && kept ? store.at(lists, rev) : NO_PANEL_STATE), [store, kept, lists, rev])
  // Before the effects that show things in the panels, which ask for what this layout holds.
  useLayoutEffect(() => {
    panelStore.current = store
    store?.settle(lists, rev, used)
  }, [store, lists, rev, used])
  // The window's size, before each drawing: a panel makes room, or has it again, in the same frame (ADR 0054).
  const box = useRef<HTMLDivElement>(null)
  const { on, width, height } = leastOf(useOwn())
  useLayoutEffect(() => {
    const el = box.current
    const bar = el?.querySelector(':scope > .bar')
    // The tabs are in the centre, and take nothing of what it keeps for its content.
    const tabLine = () => el?.querySelector('.centre > .tabline')?.getBoundingClientRect().height ?? 0
    if (!store || !el || !bar) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      if (r.width > 0) store.room({ width: r.width, height: r.height, head: bar.getBoundingClientRect().height + tabLine() }, { on, width, height })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    ro.observe(bar)
    return () => ro.disconnect()
  }, [store, on, width, height])
  const views = useMemo(
    () => new Map(Object.values(model.views).flatMap((v) => (v.project === projectId ? [[v.placement, v] as const] : []))),
    [model.views, projectId],
  )
  const pages = useMemo(() => new Map(Object.values(model.pages).flatMap((p) => (p.project === projectId ? [[p.id, p] as const] : []))), [model.pages, projectId])
  const rooms = useMemo(() => new Map(Object.values(model.rooms).flatMap((r) => (r.project === projectId ? [[r.id, r] as const] : []))), [model.rooms, projectId])
  const files = useMemo(() => new Map(Object.values(model.files).flatMap((f) => (f.project === projectId ? [[f.id, f] as const] : []))), [model.files, projectId])
  // Fetched with the first file, not with its first look.
  useEffect(() => {
    if (!guest && files.size) void loadOwners()
  }, [guest, files])
  // What an agent opened out of sight is marked, in the tab row and in the panels; what is on show stays, with the keys.
  const { selected, shown, focused } = useViewState(viewed.view)
  const [marks, setMarks] = useState(() => ({ project: projectId, keys: (projectId && newsOf(session).get(projectId)?.keys) || NO_NEWS }))
  /** `newsOf`'s, held in a ref: the marks are set from what was seen before. */
  const seenNews = useRef<Map<string, News> | null>(null)
  useEffect(() => {
    if (guest || !projectId) return
    const news = (seenNews.current ??= newsOf(session))
    const had = news.get(projectId)
    const mine = { opens: opensOf(files, byId), keys: had?.keys ?? NO_NEWS }
    news.set(projectId, mine)
    // The first look at a project takes what is there as known.
    const opened = had ? cameSince(had.opens, mine.opens) : []
    // The person typed `aloft file open` in the shell that has the keys here: it is their own act, and comes in front.
    const typed = new Set<string>()
    for (const key of opened) {
      const id = Number(key.slice(1))
      const f = key.startsWith('f') ? files.get(id) : undefined
      const t = key.startsWith('t') ? byId.get(id) : undefined
      const shell = f?.typedIn ?? t?.file?.typedIn
      if (shell === undefined || !typesIn(shell)) continue
      typed.add(key)
      if (f ? raiseFile(f, layout.overlays) : t && raiseCommand(t, layout.overlays)) continue
      // A panel over the centre would cover it.
      panelStore.current?.putAway()
      if (f) held.show?.(projectId, id, true)
      else commandNow.current(id)
    }
    const came = opened.filter((key) => !typed.has(key))
    for (const key of came) panelStore.current?.quiet(key, { open: false, typing: typingIn })
    const drawn = drawnIn(layout, { selected, shown, focused })
    setMarks((m) => {
      const keys = nextNews(m.project === projectId ? m.keys : mine.keys, came, markable(files, byId), layout, drawn)
      mine.keys = keys
      return m.project === projectId && m.keys === keys ? m : { project: projectId, keys }
    })
  }, [files, byId, guest, layout, projectId, selected, shown, focused, session])
  const notices = useMemo(() => new PluginNotices(), [])
  const win: Win = {
    project,
    layout,
    tabs: byId,
    views,
    pages,
    rooms,
    files,
    news: marks.project === projectId ? marks.keys : NO_NEWS,
    view: viewed.view,
    guest,
    panels,
    panelStore: store,
    actions,
    ask: (d: Ask) => askDialog(d),
    notice,
    notices,
  }
  // A plugin's notices and effects in this window (none for a guest). The handlers read the window as it is now.
  const pluginWin = useRef({ model, project, pick, byId, layout, actions })
  useEffect(() => {
    pluginWin.current = { model, project, pick, byId, layout, actions }
  })
  useEffect(() => {
    if (guest) return
    const names = () => new Map((pluginWin.current.model.plugins ?? []).map((p) => [p.id, p.name]))
    const reveal: Reveal = {
      name: (t) => {
        const { project: p, byId: ts, model: m } = pluginWin.current
        if (!p) return null
        if ('terminal' in t) return ts.get(t.terminal)?.title ?? null
        const v = m.views[t.placement]
        return v?.project === p.id ? viewName(v, t.placement) : null
      },
      show: (t, keys, clicked) => {
        const { project: p, byId: ts, pick: choose, layout: l, actions: a } = pluginWin.current
        if (!p) return
        if ('terminal' in t) {
          if (ts.has(t.terminal)) choose(p.id, t.terminal)
          return
        }
        const at = t.placement
        if (topOfView(l, at)) choose(p.id, { view: at })
        else if ([...l.left, ...l.right, ...l.bottom].some((d) => 'placement' in d && d.placement === at)) a.showDocked(`v${at}`)
        else showView(at, clicked)
        if (keys) focusPage(at)
      },
    }
    const onFile: FileEffects = async (fx, by, pressed) => {
      if (fx.kind === 'showFileTypes') return navigate({ page: 'settings', section: 'files' })
      const { project: at, path } = fx
      if (fx.kind === 'openFileWith') return askDialog({ kind: 'openWith', file: { project: at, path } })
      if (fx.kind === 'revealFile') return revealFile?.(at, path)
      if (fx.kind === 'downloadFile' && ownOf(path)) return saveCopy(session, at, path, pressed)
      if (fx.kind === 'downloadFile') return (revealFile?.(at, path) ?? download?.(session, at, path, pressed))
      const { line, place, keep } = fx
      await pluginWin.current.actions.openFile({ project: at, path, keep, by, ...(line === undefined ? {} : { line }), ...(place === undefined ? {} : { place }) })
    }
    let off = () => {}
    const watch = (c: typeof session.client) => {
      off()
      off = () => {}
      if (!c) return
      const a = c.on('notice.show', (d) => {
        if (noticeHere(d, pluginWin.current.project?.id ?? null)) notices.show(names().get(d.plugin) ?? d.plugin, d.text, d.level)
      })
      const b = c.on('client.effect', (d) => void runEffect(d, names(), notices, reveal, onFile))
      // A view this window marked not saved is being closed: the person answers here.
      const q = c.on('view.askClose', (d) => askDialog({ kind: 'closeView', placement: d.placement, ask: d.ask }))
      const e = c.on('view.askEnded', (d) => endCloseQuestion(d.placement, d.ask))
      const t = c.on('trash.ask', (d) => {
        // The question is what the click in the page was for.
        acts.came()
        // Once: the dialog that goes says no as well.
        let said = false
        const answer = (yes: boolean) => {
          if (said) return
          said = true
          // The answer's click is none for the page that gets the keys back.
          acts.spend()
          // Refused: nobody waits for it any more, and nothing went.
          c.call('trash.answer', { ask: d.ask, trash: yes }).catch(() => yes && notice('That question had already ended, so nothing was moved to the Trash.', { error: true }))
        }
        askDialog({ kind: 'trash', ask: d, answer })
      })
      const g = c.on('trash.askEnded', (d) => endTrashQuestion(d.ask))
      off = () => {
        a()
        b()
        q()
        e()
        t()
        g()
      }
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      off()
      stop()
    }
  }, [session, guest, notices])

  // A plugin's palette row: a press in this project; a refusal is a notice.
  const pressAction = (s: Shown) => {
    if (!project) return
    acts.own()
    session.call('action.press', pressParams(project.id, s)).catch((e: unknown) => notice(`${s.pluginName}: ${why(e)}`, { error: true }))
  }
  // The app's keys, from the command table; only those the window has act yet, the rest go on to the terminal.
  useEffect(() => {
    handlers.current = {
      ...NONE,
      ...panelCommands(win),
      ...tabCommands(win, model),
      // Last: over an overlay without the keys, the move-focus keys give it the keys.
      ...overlayCommands(win),
    }
    // The palette lists what the window can do now; a guest has no palette.
    if (!guest)
      handlers.current.palette = () =>
        askDialog({ kind: 'palette', rows: [...coreRows(handlers.current), ...pluginRows(model, project?.id ?? null, viewed.view.focused, pressAction)] })
    byKey.current = (entry) => openEntryByKey(win, entry, model.settings?.newTabMenu ?? [])
    // ⌘.: the focused terminal's plugin buttons, as a menu.
    if (!guest)
      handlers.current.pluginButtons = () => {
        const t = viewed.view.focused
        if (t === null) notice('Focus a terminal first: this lists the buttons plugins put on it')
        else askDialog({ kind: 'pluginButtons', terminal: t })
      }
    // A plugin's key presses its palette action here, as its palette row would; one it has not listed here says so.
    byPluginKey.current = (k) => {
      if (guest || !project) return
      const s = paletteActions(model.actions, model.plugins, project.id, viewed.view.focused).find((x) => x.plugin === k.plugin && x.action === k.action)
      if (!s) return notice(`${model.plugins?.find((p) => p.id === k.plugin)?.name ?? k.plugin}: nothing to do here`)
      if (s.disabled) return notice(`${s.pluginName}: ${s.label} is not available now`)
      pressAction(s)
    }
  })
  const here: Here = { tab, fresh, pick }
  // One set of places for frames per page; a guest's frames are its tab row's views only.
  const [hosts] = useState(() => new Hosts())
  const [pageHosts] = useState(() => new Hosts())
  const layerPages = useMemo(() => windowPages(layout), [layout])
  const windowViews = useMemo(() => windowPlacements(layout, guest, files, views), [layout, guest, files, views])
  /** Esc a view's page did not use puts away the panel over the centre that shows it. */
  const onViewEscape = (p: number) => {
    const file = views.get(p)?.file
    if (overCentre(panels).includes(file ? `f${file.file}` : `v${p}`)) store?.putAway()
  }
  // "Send to agent" with no agent here offers the first agent that can start here (an entry of the New tab menu, or an
  // installed adapter's agent that has none yet).
  const entries = project ? entriesFor(model.settings?.newTabMenu ?? [], project.id) : []
  const firstAgent = project && !guest ? firstReady(entries, agents, model.plugins, project.id, model.settings?.newTabDismissed) : undefined
  const listed = !!firstAgent && entries.some((e) => e.id === firstAgent.id)
  const startAgent = firstAgent
    ? { label: `Start ${firstAgent.label}`, run: () => void (listed ? win.actions.openEntry(firstAgent.id) : win.actions.open(firstAgent.launch, { title: firstAgent.label })) }
    : null

  // A new tab for a text: the agents that can start in this project now.
  const kinds: SendKind[] = useMemo(
    () =>
      !project || guest
        ? []
        : (agents ?? [])
            .filter((a) => readiness(a, model.plugins?.find((p) => p.id === a.plugin)?.on.includes(project.id) ?? true).way === 'start')
            .map((a) => ({ agent: a.id, label: a.label, mark: a.mark, models: a.models })),
    [agents, model.plugins, project, guest],
  )

  return (
    <WinContext.Provider value={win}>
      <HereContext.Provider value={here}>
        <HostsContext.Provider value={hosts}>
        <PageHostsContext.Provider value={pageHosts}>
          <SendHost project={guest ? null : project} tabs={guest ? [] : tabs} start={startAgent} off={guest} kinds={kinds}>
          <div ref={box} className="window" data-guest={guest ? '' : undefined} data-phone={panels.phone ? '' : undefined}>
            <Bar />
            <Centre />
            <Panels />
            {/* The window's plugin frames, over their hosts' places: the tab row's views, and for the owner the panels'. */}
            <ViewLayer placements={windowViews} onEscape={onViewEscape} />
            <PageLayer pages={layerPages} />
            <Overlays />
            <DialogHost />
            <ToastLayer>
              <PluginNoticeList notices={notices} />
              <Toasts />
            </ToastLayer>
            {/* The one thing said aloud on its own: an agent of this project that comes to need the person. */}
            <WindowNeedsYou project={project?.id ?? null} tabs={tabs} />
          </div>
          </SendHost>
        </PageHostsContext.Provider>
        </HostsContext.Provider>
      </HereContext.Provider>
    </WinContext.Provider>
  )
}

/** Every command off: a window turns on those it has. */
const NONE: CommandHandlers = {
  fileNotes: null,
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
  moveLeft: null,
  moveRight: null,
  moveUp: null,
  moveDown: null,
  leftPanel: null,
  bottomPanel: null,
  rightPanel: null,
  overlays: null,
  settings: null,
  openProject: null,
  palette: null,
  pluginButtons: null,
}
