// The panels at the window's edges (ADR 0053): each draws up to three of its things at once, stacked at the sides and side by
// side at the bottom, with a line between each two, and its strip beside it (PanelStrip.tsx). What is shown and the sizes
// are this window's own (panelStore.ts, sizes.ts). Hiding ends nothing.
// With no room beside the centre a panel makes room, and the person has it over the centre (ADR 0054): a click on the
// centre, or Esc with the keys in it, puts it away; its pin keeps it beside the centre. On a phone the strips are one row
// under the centre, and one thing at a time covers it.
// Also the window's word about programs out of the tab row: a terminal the daemon put in the bottom panel because it
// had no place is told once, and a docked or overlay program that failed is told with its code.

import type { CommandHandlers, PanelCommand } from '@agentloft/sdk/commands.ts'
import { keyOf as keyLabel } from '@agentloft/sdk/keymap.ts'
import type { TabInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { PaneNotes } from '../agents/PaneNotes.tsx'
import { PageHost } from '../browser/PageHost.tsx'
import { useApp, useHere, useWin, type Win } from '../context.ts'
import { FilePane } from '../files/FilePane.tsx'
import { where } from '../keys.ts'
import { onFramePress } from '../plugins/frameFocus.ts'
import { ViewHeader, ViewPlace } from '../plugins/ViewHost.tsx'
import { hiddenRooms, roomWords } from '../rooms/names.ts'
import { RoomActions, RoomPane } from '../rooms/RoomPane.tsx'
import { RoomSign } from '../rooms/RoomSign.tsx'
import { focus } from '../terminal/focus.ts'
import { TerminalView } from '../terminal/TerminalView.tsx'
import { AgentMark, Icon, KindMark } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { agentGlyph, useAgents } from './agents.ts'
import { uncovered } from './covered.ts'
import { entriesFor, entryLaunch, launchHint } from './entries.ts'
import { FrameButtons } from './Frame.tsx'
import { inSight, isSeen } from './panelStore.ts'
import { PanelStrip } from './PanelStrip.tsx'
import { AT, part } from './room.ts'
import { leafOfKey, places, resized, shares, SIDES } from './shown.ts'
import { saveRestore, untold } from './sizes.ts'
import { Splitter } from './Splitter.tsx'
import { DOCK_ICON } from './TabMenu.tsx'
import { TabMarks } from './TabMarks.tsx'
import { ThingItems, thingOf, type MoveThing, type Thing } from './things.tsx'
import './frame.css'

const NAME: Record<Zone, string> = { left: 'Left panel', bottom: 'Bottom panel', right: 'Right panel' }
const COMMAND: Record<Zone, PanelCommand> = { left: 'leftPanel', bottom: 'bottomPanel', right: 'rightPanel' }

/** The keys that show or hide the panels; a guest has no panels. */
export function panelCommands(w: Win): Pick<CommandHandlers, PanelCommand> {
  if (w.guest || !w.project) return { leftPanel: null, bottomPanel: null, rightPanel: null }
  return { leftPanel: () => w.actions.panel('left'), bottomPanel: () => w.actions.panel('bottom'), rightPanel: () => w.actions.panel('right') }
}

/** Whether what a panel shows has the keys: in its body, or in one of its views or pages, drawn in the layer over the
 * window. */
export function typingIn(side: Zone, on: readonly string[]): boolean {
  const at = document.activeElement
  if (!at || at === document.body) return false
  return at.closest(`.panel.${side} .pb`) !== null || inFrameOf(at, on)
}

/** Whether `at` is in the frame of one of these things. */
function inFrameOf(at: Element, on: readonly string[]): boolean {
  const frame = at.closest<HTMLElement>('.vframe')?.dataset
  return frame !== undefined && (on.includes(`w${frame.page}`) || on.includes(`v${frame.placement}`) || on.includes(`f${frame.file}`))
}

/** Whether `at` is in a panel: anywhere in it, or in a view or page it shows. */
const isIn = (at: Element | null, side: Zone, on: readonly string[]) => at !== null && (at.closest(`.panel.${side}`) !== null || inFrameOf(at, on))

/** What a program that ended by itself, and not well, is told with; null for a clean end or any other state. */
export function failure(t: TabInfo): string | null {
  if (t.state.kind !== 'exited' || t.state.closed || t.state.code === 0) return null
  return t.state.code === null ? `${t.title} was ended by a signal.` : `${t.title} failed with exit code ${t.state.code}.`
}

export function Panels(): ReactNode {
  const w = useWin()
  const { model } = useApp()
  const { tab: shown } = useHere()
  const { project, layout, tabs, view, guest, panels, panelStore, actions, notice } = w
  const id = project?.id ?? null
  const leaving = useOverFocus()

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
    panelStore?.reveal('bottom')
  }, [id, guest, repaired, tabs, notice, panelStore])

  // One more than a panel shows took the place of the one shown longest.
  useEffect(() => w.panelStore?.onMadeRoom((key) => notice(`“${thingOf(w, key).name}” made room. Its icon is still on the strip.`)), [w, notice])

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
        // Gone: the keys go back to what is on show when this window's person closed it or it ended by itself.
        const closed = then.state.kind === 'exited' ? then.state.closed : null
        focus.ended(t, uncovered(panelStore, shown?.terminal ?? null), closed)
      }
    }
  })

  /** The icon picked up, while one is dragged. */
  const [dragging, setDragging] = useState<string | null>(null)
  /** What moved, until its button is drawn in its new place: that one has the focus then. */
  const follow = useRef<string | null>(null)
  const [said, setSaid] = useState('')
  const saying = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(saying.current), [])
  const moveThing: MoveThing = (key, to, anchor) => {
    follow.current = key
    void actions.dock(key, to, anchor)
    const l = [...(w.panelStore?.state.sides[to].keys ?? [])]
    clearTimeout(saying.current)
    setSaid('')
    // After what the focus says of itself.
    saying.current = setTimeout(() => setSaid(`${thingOf(w, key).name}: ${l.indexOf(key) + 1} of ${l.length} in the ${to} panel`), 500)
  }
  useLayoutEffect(() => {
    const key = follow.current
    if (key === null) return
    follow.current = null
    const b = document.querySelector<HTMLElement>(`.pstrip [data-key="${key}"]`)
    b?.focus({ preventScroll: true })
    b?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })

  if (!project || guest) return null
  const panel = (side: Zone) => (isSeen(panels, side) ? <PanelSide key={side} side={side} moveThing={moveThing} leaving={leaving} /> : null)
  const strip = (side: Zone) => <PanelStrip key={`${side} strip`} side={side} onDrag={setDragging} move={moveThing} />
  return (
    <>
      {panels.phone ? (
        <>
          {SIDES.map(panel)}
          <div className="strips">{SIDES.map(strip)}</div>
        </>
      ) : (
        SIDES.map((side) => (
          <Fragment key={side}>
            {panel(side)}
            {strip(side)}
          </Fragment>
        ))
      )}
      {dragging === null
        ? null
        : SIDES.filter((side) => !panels.sides[side].keys.length).map((side) => (
            <div key={side} className={`pzone ${side}`} data-side={side} aria-hidden="true">
              {NAME[side]}
            </div>
          ))}
      <div className="al-sr" aria-live="polite">
        {said}
      </div>
    </>
  )
}

/** The least a thing beside others takes, in pixels: its header and some lines, or some columns. */
const LEAST = { column: 96, row: 180 }

/** The keys while a panel is over the centre: they go into it as it opens, and back once it is away. Also what puts it
 * away: a press on the centre, and Esc while the keys are in it and are not a terminal's. Answers what a panel calls as it
 * goes out of sight, still in the page; `covered`: it was over the centre. */
function useOverFocus(): (side: Zone, was: readonly string[], covered: boolean) => void {
  const w = useWin()
  const { tab } = useHere()
  const { panels, panelStore } = w
  const over = SIDES.find((s) => panels.where[s] === 'over') ?? null
  const on = over ? inSight(panels, over) : []
  const last = useRef({ w, tab, on })
  useLayoutEffect(() => {
    last.current = { w, tab, on }
  })
  /** The button the person opened it with from the keyboard: the focus goes back there. */
  const back = useRef<HTMLElement | null>(null)
  const here = useRef(true)
  useLayoutEffect(() => {
    here.current = true
    return () => void (here.current = false)
  }, [])

  const { front } = panels
  useEffect(() => {
    if (over === null) return void (back.current = null)
    const at = document.activeElement
    if (at instanceof HTMLElement && at.matches('.psb:focus-visible, .panel-btns > :focus-visible')) back.current = at
    if (isIn(at, over, last.current.on)) return
    const leaf = front !== null && last.current.on.includes(front) ? leafOfKey(front) : null
    if (typeof leaf === 'number') {
      last.current.w.view.show(leaf)
      focus.take(leaf)
    } else {
      // The tab on show has the keys no more: what is typed now is not for it.
      focus.off()
      document.querySelector<HTMLElement>(`.panel.${over}`)?.focus({ preventScroll: true })
    }
  }, [over, front])

  useEffect(() => {
    if (over === null || !panelStore) return
    const onDown = (e: PointerEvent) => {
      const at = e.target as Element
      // Not the tabs over it: they stay in reach with the panel there, and a press on them is theirs alone.
      if (at.closest('.cbody') || (at.closest('.window > .frame-layer') && !inFrameOf(at, last.current.on))) panelStore.putAway()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      const at = e.target as Element
      // A terminal's programs have a use for Esc; an open menu or dialog closes first.
      if (!isIn(at, over, last.current.on) || at.closest('.xterm') || document.querySelector('dialog[open], .al-menu:popover-open')) return
      e.preventDefault()
      panelStore.putAway()
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey)
    // This window sees no press inside a page, only that the focus went there.
    const off = onFramePress((frame) => {
      if (frame.closest('.window > .frame-layer') && !inFrameOf(frame, last.current.on)) panelStore.putAway()
    })
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey)
      off()
    }
  }, [over, panelStore])

  return useCallback((side, was, covered) => {
    if (!here.current) return
    const at = document.activeElement
    const had = focus.terminal !== null && was.includes(`t${focus.terminal}`)
    // The keys of its terminal, with the focus on a button just clicked, reach nothing.
    const idle = at === null || at === document.body || (at instanceof HTMLButtonElement && !at.matches(':focus-visible'))
    if (!isIn(at, side, was) && !(had && idle)) return
    const to = back.current
    back.current = null
    // Once the store has this drawing's layout too.
    queueMicrotask(() => {
      const { w: win, tab: shown } = last.current
      const p = win.panelStore?.state
      if (!p || SIDES.some((s) => p.where[s] === 'over')) return
      // Closed or moved, its keys go the way of its terminal; hidden from beside the centre, it keeps them.
      const { keys, open } = p.sides[side]
      if (was.length ? !was.some((k) => keys.includes(k)) || !(covered || open) : !covered) return
      if (to?.isConnected) {
        focus.off()
        to.focus()
      } else if (shown) {
        win.view.show(shown.terminal)
        focus.take(shown.terminal)
      } else if (had) focus.off()
    })
  }, [])
}

function PanelSide({ side, moveThing, leaving }: { side: Zone; moveThing: MoveThing; leaving(side: Zone, was: readonly string[], covered: boolean): void }) {
  const w = useWin()
  const { panels, panelStore } = w
  const { phone } = panels
  const at = panels.at[side]
  const over = panels.where[side] === 'over'
  const keys = inSight(panels, side)
  const box = useRef<HTMLElement>(null)
  const now = useRef({ keys, over })
  useLayoutEffect(() => {
    now.current = { keys, over }
  })
  useLayoutEffect(() => () => leaving(side, now.current.keys, now.current.over), [side, leaving])
  const [placed, setPlaced] = useState(() => ({ keys, at: places(new Map(), keys) }))
  if (placed.keys.join() !== keys.join()) setPlaced({ keys, at: places(placed.at, keys) })
  const axis = side === 'bottom' ? 'row' : 'column'
  const parts = shares(keys, panels.shares)
  /** Where the line after the `i`th sits, 0 to 1 along the panel. */
  const line = (i: number) => parts.slice(0, i + 1).reduce((a, b) => a + b, 0)
  const resize = (i: number) => (to: number) => {
    const r = box.current?.getBoundingClientRect()
    const long = r ? (axis === 'row' ? r.width : r.height) : 0
    const next = resized(parts, i, to, long > 0 ? LEAST[axis] / long : 0.1)
    panelStore?.share(Object.fromEntries(keys.map((k, j) => [k, next[j]!])))
  }
  // Its strip, or the gap to the window's edge, is part of what the line takes.
  const of = part(side, at)
  const size = { '--size': side === 'bottom' ? `calc(${of} * (100dvh - var(--al-top, 0px)) - var(--edge-bottom))` : `calc(${of * 100}vw - var(--edge-${side}))` } as CSSProperties
  const Tag = side === 'bottom' ? 'section' : 'aside'
  return (
    <>
      {phone ? null : (
        <Splitter
          axis={side === 'bottom' ? 'column' : 'row'}
          side={side}
          over={over}
          style={size}
          at={at}
          set={(to) => panelStore?.resize(side, to)}
          reset={() => panelStore?.start(side) ?? AT[side]}
          label={`Resize the ${side} panel`}
        />
      )}
      <Tag ref={box} className={`panel ${side}${over ? ' over' : ''}`} aria-label={NAME[side]} data-axis={axis} tabIndex={over ? -1 : undefined} style={size}>
        {keys.length ? (
          keys.map((key, i) => (
            <Fragment key={placed.at.get(key) ?? key}>
              {i > 0 ? (
                <Splitter
                  axis={axis}
                  at={line(i - 1)}
                  set={resize(i - 1)}
                  reset={line(i - 1) + (parts[i]! - parts[i - 1]!) / 2}
                  label={`Resize ${thingOf(w, keys[i - 1]!).name} and ${thingOf(w, key).name}`}
                />
              ) : null}
              <Section
                thing={thingOf(w, key)}
                share={parts[i]!}
                bare={side === 'bottom' && keys.length === 1 && !over && !panels.pins.has(side)}
                pin={i === 0 && !phone && (over || panels.pins.has(side)) ? side : null}
                move={moveThing}
              />
            </Fragment>
          ))
        ) : (
          <div className="card psec">
            <Empty side={side} />
          </div>
        )}
      </Tag>
    </>
  )
}

/** Keeps the panel beside the centre whatever the room, or lets it make room again. */
function Pin({ side }: { side: Zone }) {
  const { panels, panelStore } = useWin()
  const on = panels.pins.has(side)
  return (
    <button
      type="button"
      className="al-ghost al-icon al-small pin"
      aria-pressed={on}
      aria-label="Keep this panel beside the agent"
      title={on ? 'Unpin: this panel makes room for the agent again' : 'Keep this panel beside the agent'}
      onClick={() => panelStore?.pin(side, !on)}
    >
      <Icon name="pin" />
    </button>
  )
}

/** One thing on show in a panel: its header (its name, its own buttons, its menu) and itself. `bare`: a terminal alone at
 * the bottom has its name on the strip right below, so it has no header, unless what opened it put buttons there. `pin`:
 * the panel whose pin it has. */
function Section({ thing, share, bare, pin, move }: { thing: Thing; share: number; bare: boolean; pin: Zone | null; move: MoveThing }) {
  const { session, look } = useApp()
  const { project, actions, views } = useWin()
  const { key, name, tab } = thing
  const leaf = leafOfKey(key)
  const room = typeof leaf === 'object' && 'room' in leaf ? leaf.room : null
  const view = typeof leaf === 'object' && 'view' in leaf ? leaf.view : null
  const more = (
    <Menu
      label={`${name}: more`}
      where="end"
      trigger={(t) => (
        <button type="button" className="al-ghost al-icon al-small" aria-label={`${name}: more`} title="More" {...t}>
          <Icon name="dots" />
        </button>
      )}
    >
      <ThingItems thing={thing} move={move} />
    </Menu>
  )
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header and what it names, not a form's fieldset
    <div className="card psec" role="group" aria-label={name} data-key={key} data-plugin={view === null ? undefined : views.get(view)?.plugin} style={{ flexGrow: share }}>
      {view !== null ? (
        <ViewHeader
          v={views.get(view)}
          placement={view}
          closable={false}
          icons
          extra={
            <>
              {pin ? <Pin side={pin} /> : null}
              {more}
            </>
          }
        />
      ) : bare && tab && !tab.frame?.buttons.length ? null : (
        <div className="ch">
          {tab ? <TabMarks tab={tab} /> : <Icon name={thing.icon} />}
          <h2 title={name}>{name}</h2>
          {tab ? <RoomSign terminal={tab.terminal} /> : null}
          <span className="sp" />
          {tab ? <FrameButtons tab={tab} /> : null}
          {pin ? <Pin side={pin} /> : null}
          {room === null ? more : <RoomActions room={room} items={<ThingItems thing={thing} move={move} end={false} />} />}
        </div>
      )}
      <div className="pb">
        {view !== null ? (
          <ViewPlace placement={view} />
        ) : room !== null ? (
          <RoomPane room={room} head={false} />
        ) : tab ? (
          <>
            {project ? <PaneNotes key={tab.terminal} tab={tab} project={project.id} /> : null}
            <TerminalView
              // One view while the bottom goes from terminal to terminal, as the centre's lone tab has: a view made anew
              // would drop the focus until it is drawn, and keys typed meanwhile would reach nothing.
              key="terminal"
              session={session}
              tab={tab}
              owner
              look={look}
              folder={project?.folder ?? null}
              active
              onClose={(t) => actions.close([t.terminal])}
              onPath={(path, line) => tab && actions.openPath(tab.project, path, line)}
            />
          </>
        ) : typeof leaf === 'object' && 'page' in leaf ? (
          <PageHost page={leaf.page} />
        ) : typeof leaf === 'object' && 'file' in leaf ? (
          <FilePane key={leaf.file} file={leaf.file} held="panel" />
        ) : null}
      </div>
    </div>
  )
}

/** An empty panel says what can go there and offers one way to put something there. */
function Empty({ side }: { side: Zone }) {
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
              void actions.openIn(side, entryLaunch(e), e.launch.kind === 'shell' ? undefined : e.label)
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

const keyHint = (side: Zone) => {
  const command = COMMAND[side]
  const k = command ? keyLabel(command, where()) : null
  return k ? ` (${k})` : ''
}

/**
 * The bar's three panel buttons, at its right end: pressed while the panel is in sight; one out of sight with programs in it
 * shows a dot, and says which. A guest has no panels.
 */
export function PanelButtons(): ReactNode {
  const w = useWin()
  const { project, guest, panels, actions } = w
  if (!project || guest) return null
  return (
    <span className="panel-btns">
      {SIDES.map((side) => {
        const seen = isSeen(panels, side)
        const running = seen ? [] : panels.sides[side].keys.flatMap((k) => thingOf(w, k).tab ?? [])
        return (
          <button
            key={side}
            type="button"
            className="tb icon"
            aria-pressed={seen}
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
