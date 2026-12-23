// The bottom and right panels: the programs docked there, a tab each with its ✕ (for the pointer; the strip holds only
// tabs for assistive technology, and Delete or the tab's menu closes one), the buttons of the one on show, and a
// button that hides the panel. Hiding ends nothing; ✕ ends the program. A panel's size is this window's own (sizes.ts).
// Also the window's word about programs out of the tab row: a terminal the daemon put in the bottom panel because it
// had no place is told once, and a docked or overlay program that failed is told with its code.

import type { CommandHandlers, PanelCommand } from '@agentloft/sdk/commands.ts'
import { keyOf as keyLabel } from '@agentloft/sdk/keymap.ts'
import type { TabInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useApp, useHere, useWin, type Win } from '../context.ts'
import { where } from '../keys.ts'
import { focus } from '../terminal/focus.ts'
import { ViewHost } from '../plugins/ViewHost.tsx'
import { TerminalView } from '../terminal/TerminalView.tsx'
import { PaneNotes } from '../agents/PaneNotes.tsx'
import { AgentMark, Icon, KindMark } from '../ui/kit.tsx'
import { agentGlyph, useAgents } from './agents.ts'
import { ContextMenu, Menu, MenuItem, menuUnder, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import { entriesFor, launchHint } from './entries.ts'
import { FrameButtons } from './Frame.tsx'
import { saveRestore, sizesFor, untold } from './sizes.ts'
import { Splitter } from './Splitter.tsx'
import { dock, DOCK_ICON, DOCKS, LeafMark, PageItems, RoomItems, ViewItems } from './TabMenu.tsx'
import { viewName } from './tabs.ts'
import { PageHost } from '../browser/PageHost.tsx'
import { pageName } from '../browser/names.ts'
import { hiddenRooms, roomName, roomWords } from '../rooms/names.ts'
import { RoomPane } from '../rooms/RoomPane.tsx'
import { RoomSign } from '../rooms/RoomSign.tsx'
import { TabMarks } from './TabMarks.tsx'
import { useViewState } from './TabRow.tsx'
import './frame.css'

type Side = Zone
const SIDES: readonly Side[] = ['left', 'bottom', 'right']
const NAME: Record<Side, string> = { left: 'Left panel', bottom: 'Bottom panel', right: 'Right panel' }
const COMMAND: Record<Side, PanelCommand> = { left: 'leftPanel', bottom: 'bottomPanel', right: 'rightPanel' }

/** Where a panel's splitter sits along the window by default, and how far it may go: a panel takes 10% to 60%. The
 * left one's line is 25% along the window, the others' 75%. */
const AT: Record<Side, number> = { left: 0.25, bottom: 0.75, right: 0.75 }
const clampPanel = (side: Side, at: number) => (side === 'left' ? Math.min(0.6, Math.max(0.1, at)) : Math.min(0.9, Math.max(0.4, at)))

/** The keys that show or hide the panels; a guest has no panels. */
export function panelCommands(w: Win): Pick<CommandHandlers, PanelCommand> {
  // The left panel's key: none until the left panel is wired here.
  if (w.guest || !w.project) return { leftPanel: null, bottomPanel: null, rightPanel: null }
  return { leftPanel: () => w.actions.panel('left'), bottomPanel: () => w.actions.panel('bottom'), rightPanel: () => w.actions.panel('right') }
}

/** A panel tab to show, by its key (`v6`), asked for by something other than a click on it (a plugin's reveal). */
const wanted = new EventTarget()
interface Ask {
  key: string
  /** Not the person's act (an agent's page): a panel tab the person types in stays, and the new one is marked. */
  quiet: boolean
}
/** Kept until a panel holding it takes it: the panel may open only after it is asked for. */
let pendingTab: Ask | null = null
export function showDocked(key: string, quiet = false): void {
  pendingTab = { key, quiet }
  wanted.dispatchEvent(new CustomEvent('show', { detail: pendingTab }))
}

/** Whether the panel's tab on show has the keys: its terminal in `body`, or its view or page, drawn in the layer over
 * the window. */
function hasKeys(body: HTMLElement | null, on: DockTab | null): boolean {
  const at = document.activeElement
  if (!at || at === document.body) return false
  if (body?.contains(at)) return true
  const over = at.closest<HTMLElement>('.vframe')?.dataset
  if (!over || !on) return false
  // A room is drawn in the panel itself.
  return on.page !== undefined ? over.page === String(on.page) : on.view !== undefined && over.placement === String(on.view)
}

/** A panel's tab: a docked terminal, a plugin view, a page of the Browser, or a room. */
type DockTab =
  | { key: string; tab: TabInfo; view?: undefined; page?: undefined; room?: undefined }
  | { key: string; tab?: undefined; view: number; page?: undefined; room?: undefined }
  | { key: string; tab?: undefined; view?: undefined; page: number; room?: undefined }
  | { key: string; tab?: undefined; view?: undefined; page?: undefined; room: number }

/** The terminals the window knows and the views docked on a side, in the layout's order. */
function docked(layout: Layout, tabs: ReadonlyMap<number, TabInfo>, side: Zone): DockTab[] {
  return layout[side].flatMap((d): DockTab[] => {
    if ('placement' in d) return [{ key: `v${d.placement}`, view: d.placement }]
    if ('page' in d) return [{ key: `w${d.page}`, page: d.page }]
    if ('room' in d) return [{ key: `r${d.room}`, room: d.room }]
    const t = tabs.get(d.terminal)
    return t ? [{ key: `t${d.terminal}`, tab: t }] : []
  })
}

/** What a program that ended by itself, and not well, is told with; null for a clean end or any other state. */
export function failure(t: TabInfo): string | null {
  if (t.state.kind !== 'exited' || t.state.closed || t.state.code === 0) return null
  return t.state.code === null ? `${t.title} was ended by a signal.` : `${t.title} failed with exit code ${t.state.code}.`
}

export function Panels(): ReactNode {
  const w = useWin()
  const { model } = useApp()
  const { tab: shown } = useHere()
  const { project, layout, tabs, view, guest, panels, actions, notice } = w
  const id = project?.id ?? null
  const sizes = useMemo(() => (id ? sizesFor(id) : null), [id])
  const read = () => ({
    sizes,
    left: sizes?.get('left', AT.left) ?? AT.left,
    bottom: sizes?.get('bottom', AT.bottom) ?? AT.bottom,
    right: sizes?.get('right', AT.right) ?? AT.right,
  })
  const [at, setAt] = useState(read)
  // Another project: its own sizes.
  if (at.sizes !== sizes) setAt(read())
  const move = (side: Side) => (v: number) => {
    const next = clampPanel(side, v)
    setAt((a) => ({ ...a, [side]: next }))
    sizes?.set(side, next)
  }

  // What this device's view last showed, for the next start of this project here.
  useEffect(() => {
    if (!id) return
    return view.onChange(() => saveRestore(id, { shown: view.shown, focused: view.focused }))
  }, [id, view])

  // Terminals the daemon put in the bottom panel because they had no place: told once in this browser.
  const repaired = id ? model.repaired[id] : undefined
  useEffect(() => {
    if (!id || guest || !repaired?.length) return
    const fresh = untold(id, repaired)
    if (fresh.length === 0) return
    const names = fresh.map((t) => tabs.get(t)?.title ?? `Terminal ${t}`)
    notice(
      `${names.join(', ')} had no place in the layout, so ${fresh.length === 1 ? 'it is' : 'they are'} in the bottom panel now.`,
    )
    actions.panel('bottom', true)
  }, [id, guest, repaired, tabs, notice, actions])

  // Programs out of the tab row (docked, or in the stack) as they were: a failed end is told, and the keys of one that
  // went away are handed on.
  const outside = useMemo(() => {
    const ids = [...layout.bottom, ...layout.right, ...layout.left, ...layout.overlays].flatMap((d) => ('terminal' in d ? [d.terminal] : []))
    return new Map(ids.flatMap((t) => (tabs.has(t) ? [[t, tabs.get(t)!] as const] : [])))
  }, [layout, tabs])
  const before = useRef<{ project: string | null; tabs: ReadonlyMap<number, TabInfo> }>({ project: id, tabs: outside })
  useEffect(() => {
    const was = before.current
    before.current = { project: id, tabs: outside }
    if (was.project !== id || guest) return
    for (const [t, then] of was.tabs) {
      const now = outside.get(t) ?? (tabs.has(t) ? null : undefined)
      if (now) {
        // The same run going from running to a failed end, seen here: told once.
        if (then.state.kind === 'running' && now.run === then.run) {
          const failed = failure(now)
          if (failed) notice(failed, { error: true })
        }
      } else if (now === undefined) {
        // Gone: the keys go back to the tab on show when this window's person closed it or it ended by itself.
        const closed = then.state.kind === 'exited' ? then.state.closed : null
        focus.ended(t, shown?.terminal ?? null, closed)
      }
    }
  })

  if (!project || guest) return null
  return (
    <>
      {SIDES.map((side) =>
        panels[side] ? (
          <PanelSide key={side} side={side} at={at[side]} set={move(side)} programs={docked(layout, tabs, side)} />
        ) : null,
      )}
    </>
  )
}

function PanelSide({ side, at, set, programs }: { side: Side; at: number; set(at: number): void; programs: DockTab[] }) {
  const { session, model, look } = useApp()
  const { project, actions, view, views, pages, rooms } = useWin()
  const [pick, setPick] = useState<string | null>(null)
  // The program whose tab's menu is open, and where.
  const [menu, setMenu] = useState<{ key: string; at: MenuAt } | null>(null)
  // A program opened or shown into this panel by the window (not by a click here) takes the panel's tab.
  const { focused } = useViewState(view)
  const [lastFocused, setLastFocused] = useState(focused)
  if (focused !== lastFocused) {
    setLastFocused(focused)
    if (focused !== null && programs.some((t) => t.tab?.terminal === focused)) setPick(`t${focused}`)
  }
  const keys = programs.map((d) => d.key).join(',')
  const body = useRef<HTMLDivElement>(null)
  /** The tab on show, for the asks below. */
  const onShow = useRef<DockTab | null>(null)
  /** Tabs that came, or loaded again, while the person typed in another one here: marked until shown. */
  const [unseen, setUnseen] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const take = (ask: Ask | null) => {
      if (ask === null || !keys.split(',').includes(ask.key)) return
      pendingTab = null
      if (!ask.quiet || !hasKeys(body.current, onShow.current)) return setPick(ask.key)
      // The one on show stays by name: the pick may have been the panel's own.
      if (onShow.current?.key === ask.key) return
      setPick(onShow.current?.key ?? null)
      setUnseen((was) => new Set(was).add(ask.key))
    }
    take(pendingTab)
    const on = (e: Event) => take((e as CustomEvent<Ask>).detail)
    wanted.addEventListener('show', on)
    return () => wanted.removeEventListener('show', on)
  }, [keys])
  const sel = programs.find((t) => t.key === pick) ?? programs.find((t) => t.tab && t.tab.terminal === view.focused) ?? programs[0] ?? null
  useLayoutEffect(() => {
    onShow.current = sel
  })
  if (sel && unseen.has(sel.key)) setUnseen(new Set([...unseen].filter((k) => k !== sel.key)))
  const size = side === 'left' ? { width: `${at * 100}vw` } : side === 'right' ? { width: `${(1 - at) * 100}vw` } : { height: `calc(${1 - at} * (100dvh - var(--al-top, 0px)))` }
  const show = (d: DockTab) => {
    setPick(d.key)
    if (!d.tab) return
    view.show(d.tab.terminal)
    // A person's pick: the program on show gets the keys.
    focus.take(d.tab.terminal)
  }
  const Tag = side === 'bottom' ? 'section' : 'aside'
  return (
    <>
      <Splitter axis={side === 'bottom' ? 'column' : 'row'} side={side} at={at} set={set} reset={AT[side]} label={`Resize the ${side} panel`} />
      <Tag className={`card panel ${side}`} aria-label={NAME[side]} style={size}>
        <div className="ch">
          {programs.length ? (
            <div className="ch-tabs" role="tablist" aria-label={NAME[side]}>
              {programs.map((d) => {
                if (!d.tab) {
                  const v = d.view === undefined ? undefined : views.get(d.view)
                  const [name, what, closing, close, leaf] =
                    d.view !== undefined
                      ? ([viewName(v, d.view), `a view from ${v?.pluginName ?? 'a plugin'}`, 'Close the view', () => actions.closeView(d.view), { view: d.view }] as const)
                      : d.page !== undefined
                        ? ([pageName(pages.get(d.page), d.page), 'a page', 'Close the page', () => actions.closePage(d.page), { page: d.page }] as const)
                        : ([roomName(rooms.get(d.room)), 'a room', 'Hide the room (its agents go on)', () => actions.hideRoom(d.room), { room: d.room }] as const)
                  return (
                    <span className="dtab" role="presentation" key={d.key}>
                      <button
                        type="button"
                        className="ch-tab"
                        role="tab"
                        aria-selected={d === sel}
                        title={`${name}, ${what}. Right-click to move it.`}
                        onClick={() => show(d)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          openOnRelease(e, (here) => setMenu({ key: d.key, at: here }))
                        }}
                        aria-keyshortcuts="Delete"
                        onKeyDown={(e) => {
                          if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                            e.preventDefault()
                            setMenu({ key: d.key, at: menuUnder(e.currentTarget) })
                          } else if (e.key === 'Delete') {
                            e.preventDefault()
                            close()
                          }
                        }}
                      >
                        <LeafMark leaf={leaf} />
                        {name}
                        {unseen.has(d.key) ? <span className="al-badge al-quiet">new</span> : null}
                        {v?.badge ? <span className="al-badge al-quiet">{v.badge}</span> : null}
                      </button>
                      <button type="button" className="x" tabIndex={-1} aria-hidden="true" title={`${closing} (Delete)`} onClick={close}>
                        <Icon name="close" />
                      </button>
                    </span>
                  )
                }
                const t = d.tab
                return (
                  <span className="dtab" role="presentation" key={d.key}>
                    <button
                      type="button"
                      className="ch-tab"
                      role="tab"
                      aria-selected={d === sel}
                      onClick={() => show(d)}
                      onContextMenu={(e) => {
                        // Opens on the release, as a tab's does (WebKit fires this on the press).
                        e.preventDefault()
                        openOnRelease(e, (here) => setMenu({ key: d.key, at: here }))
                      }}
                      aria-keyshortcuts="Delete"
                      onKeyDown={(e) => {
                        if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                          e.preventDefault()
                          setMenu({ key: d.key, at: menuUnder(e.currentTarget) })
                        } else if (e.key === 'Delete') {
                          e.preventDefault()
                          actions.close([t.terminal])
                        }
                      }}
                    >
                      <TabMarks tab={t} />
                      {t.title}
                      <RoomSign terminal={t.terminal} />
                    </button>
                    <button type="button" className="x" tabIndex={-1} aria-hidden="true" title="Close: ends the program (Delete)" onClick={() => actions.close([t.terminal])}>
                      <Icon name="close" />
                    </button>
                  </span>
                )
              })}
            </div>
          ) : (
            <span className="meta">{NAME[side]}</span>
          )}
          <PanelTabMenu side={side} tab={programs.find((d) => d.key === menu?.key)?.tab ?? null} at={menu?.at ?? null} onClose={() => setMenu(null)} />
          <ViewMenu placement={programs.find((d) => d.key === menu?.key)?.view ?? null} at={menu?.at ?? null} onClose={() => setMenu(null)} />
          <PageMenu page={programs.find((d) => d.key === menu?.key)?.page ?? null} at={menu?.at ?? null} onClose={() => setMenu(null)} />
          <RoomMenu room={programs.find((d) => d.key === menu?.key)?.room ?? null} at={menu?.at ?? null} onClose={() => setMenu(null)} />
          <span className="sp" />
          {sel?.tab ? <FrameButtons tab={sel.tab} /> : null}
          <button
            type="button"
            className="al-ghost al-icon al-small"
            aria-label={`Hide the ${side} panel`}
            title={`Hide${keyHint(side)}. Programs here keep running.`}
            onClick={() => actions.panel(side, false)}
          >
            <Icon name="minus" />
          </button>
        </div>
        <div className="pb" ref={body}>
          {sel?.view !== undefined ? (
            <ViewHost placement={sel.view} closable={false} />
          ) : sel?.page !== undefined ? (
            <PageHost page={sel.page} />
          ) : sel?.room !== undefined ? (
            <RoomPane key={sel.room} room={sel.room} />
          ) : sel?.tab ? (
            <>
              {project ? <PaneNotes key={sel.tab.terminal} tab={sel.tab} project={project.id} /> : null}
              <TerminalView
                // One view while the person goes from tab to tab, as the centre's lone tab has: a view made anew would
                // drop the focus until it is drawn, and keys typed meanwhile would reach nothing.
                key="terminal"
                session={session}
                tab={sel.tab}
                owner
                look={look}
                settings={model.settings}
                folder={project?.folder ?? null}
                active
                onClose={(t) => actions.close([t.terminal])}
              />
            </>
          ) : (
            <Empty side={side} />
          )}
        </div>
      </Tag>
    </>
  )
}

/** The menu of a docked program's tab: back to the tab row, or to another panel. */
function PanelTabMenu({ side, tab, at: placed, onClose }: { side: Side; tab: TabInfo | null; at: MenuAt | null; onClose: () => void }) {
  const w = useWin()
  return (
    <ContextMenu at={tab ? placed : null} label={`${tab?.title ?? ''}: panel tab`} onClose={onClose}>
      {tab ? (
        <>
          <MenuItem onSelect={() => void w.actions.move({ kind: 'terminal', terminal: tab.terminal }, { kind: 'tab' })}>
            <Icon name="ungroup" />
            <span className="al-lbl">Move to tabs</span>
          </MenuItem>
          {DOCKS.filter((s) => s !== side).map((s) => (
            <MenuItem key={s} onSelect={() => void dock(w, tab.terminal, s)}>
              <Icon name={DOCK_ICON[s]} />
              <span className="al-lbl">Move to the {s} panel</span>
            </MenuItem>
          ))}
          <hr />
          <MenuItem danger onSelect={() => w.actions.close([tab.terminal])}>
            <Icon name="close" />
            <span className="al-lbl">Close</span>
          </MenuItem>
        </>
      ) : null}
    </ContextMenu>
  )
}

/** An empty panel says what can go there and offers one way to put something there. */
function Empty({ side }: { side: Side }) {
  const { model } = useApp()
  const { project, rooms, layout, actions } = useWin()
  // Rooms open in this panel, so it is where one that was hidden is looked for.
  const hidden = side === 'right' ? hiddenRooms(rooms, layout) : []
  const entries = project ? entriesFor(model.settings?.newTabMenu ?? [], project.id) : []
  const agents = useAgents()
  return (
    <div className="pempty">
      {hidden.length ? (
        <section className="hrooms" aria-label="Hidden rooms">
          <b>Hidden rooms</b>
          <p>Their agents go on. Click a room to show it here.</p>
          <ul className="al-list">
            {hidden.map((r) => (
              <li key={r.id}>
                <button type="button" className="al-row" onClick={() => void actions.showRoom(r.id, 'panel')}>
                  <Icon name="room" />
                  <span className="al-row-main">
                    <span className="al-row-title">{r.title}</span>
                    <span className="al-row-meta">{roomWords(r)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <b>The {side} panel is empty</b>
      <p>
        Move a tab here from its right-click menu, or open a program here.{side === 'right' ? ' Plugins put their views here too.' : ''}
      </p>
      <Menu
        label={`Open in the ${side} panel`}
        where={side === 'bottom' ? 'up' : 'down'}
        trigger={(t) => (
          <button type="button" className="al-small" {...t}>
            <Icon name="plus" />
            Open here…
          </button>
        )}
      >
        {entries.map((e) => (
          <MenuItem
            key={e.id}
            onSelect={() =>
              void actions.open(e.launch, {
                ...(e.launch.kind === 'shell' ? {} : { title: e.label }),
                place: { kind: 'dock', where: side },
              })
            }
          >
            {e.launch.kind === 'agent' ? <AgentMark glyph={agentGlyph(e.launch, agents)} /> : <KindMark kind={e.launch.kind} />}
            <span className="al-lbl">{e.label}</span>
            <span className="al-hint">{launchHint(e.launch, agents, e.label)}</span>
          </MenuItem>
        ))}
      </Menu>
    </div>
  )
}

const keyHint = (side: Side) => {
  const command = COMMAND[side]
  const k = command ? keyLabel(command, where()) : null
  return k ? ` (${k})` : ''
}

/**
 * The bar's two panel buttons, at its right end: pressed while the panel shows; a closed panel with programs in it
 * shows a dot, and says which. A guest has no panels.
 */
export function PanelButtons(): ReactNode {
  const { project, guest, layout, tabs, panels, actions } = useWin()
  if (!project || guest) return null
  return (
    <span className="panel-btns">
      {SIDES.map((side) => {
        const open = panels[side]
        const running = open ? [] : docked(layout, tabs, side).flatMap((d) => d.tab ?? [])
        return (
          <button
            key={side}
            type="button"
            className="tb icon"
            aria-pressed={open}
            aria-label={NAME[side]}
            title={`${NAME[side]}${keyHint(side)}${running.length ? `: ${running.map((t) => t.title).join(', ')} running in it` : ''}`}
            onClick={() => actions.panel(side)}
          >
            <Icon name={DOCK_ICON[side]} />
            {running.length ? <span className="run" aria-hidden="true" /> : null}
          </button>
        )
      })}
    </span>
  )
}

/** The menu of a view's panel tab: where it may go, its plugin's items, Close. */
function ViewMenu({ placement, at, onClose }: { placement: number | null; at: MenuAt | null; onClose: () => void }) {
  const { views } = useWin()
  return (
    <ContextMenu at={placement === null ? null : at} label={`${placement === null ? '' : viewName(views.get(placement), placement)}: panel tab`} onClose={onClose}>
      {placement === null ? null : <ViewItems placement={placement} />}
    </ContextMenu>
  )
}

/** The menu of a room's panel tab. */
function RoomMenu({ room, at, onClose }: { room: number | null; at: MenuAt | null; onClose: () => void }) {
  const { rooms } = useWin()
  return (
    <ContextMenu at={room === null ? null : at} label={`${room === null ? '' : roomName(rooms.get(room))}: panel tab`} onClose={onClose}>
      {room === null ? null : <RoomItems room={room} />}
    </ContextMenu>
  )
}

/** The menu of a page's panel tab. */
function PageMenu({ page, at, onClose }: { page: number | null; at: MenuAt | null; onClose: () => void }) {
  const { pages } = useWin()
  return (
    <ContextMenu at={page === null ? null : at} label={`${page === null ? '' : pageName(pages.get(page), page)}: panel tab`} onClose={onClose}>
      {page === null ? null : <PageItems page={page} />}
    </ContextMenu>
  )
}
