// The overlay stack: the top overlay, in one modal <dialog> centred over the dimmed window, and the window's state of
// it (shown or hidden, who has the keys). stack.ts says what to do; this does it. Only the top one is drawn and
// attached; the ones under it peek out above it. Esc goes to the program (D1); the overlay key or a click on the dim
// hides the whole stack, and ✕ ends the top one.

import { RoomSign } from '../rooms/RoomSign.tsx'
import type { CommandHandlers, OverlayCommand } from '@agentloft/sdk/commands.ts'
import { keyOf, terminalKey } from '@agentloft/sdk/keymap.ts'
import { pagesOf, panes } from '@agentloft/sdk/layout.ts'
import type { EntryId, FileInfo, Methods, Overlay, TabInfo, ViewInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { useApp, useHere, useWin, type Win } from '../context.ts'
import { setWhere, where } from '../keys.ts'
import { useOwn } from '../own.ts'
import { focus } from '../terminal/focus.ts'
import {
  dropTypedBefore,
  focusNow,
  focusTerminal,
  openedHere,
  TerminalView,
  typeBeforeView,
  viewportHint,
} from '../terminal/TerminalView.tsx'
import { Icon, KindMark } from '../ui/kit.tsx'
import type { Model } from '../session/model.ts'
import { closesSent, refusalWords } from './actions.ts'
import { uncovered } from './covered.ts'
import { FrameButtons } from './Frame.tsx'
import type { PanelStore } from './panelStore.ts'
import { ActionGroups } from '../plugins/ActionButtons.tsx'
import { UNDER_CORE_DIALOGS } from '../plugins/FrameLayer.tsx'
import type { FrameHandle } from '../plugins/ViewFrame.tsx'
import { ViewLayer, ViewPane } from '../plugins/ViewHost.tsx'
import { act, EMPTY, fileOfId, hide, onLayout, overlayId, placementOf, pressEntry, pageOfId, pressKey, roomOfId, sizeOf, type Ended, type OverlayId, type Stack } from './stack.ts'
import { focusWebPage, PageHeader, PageLayer, PagePlace } from '../browser/PageHost.tsx'
import { pageName, type Pages } from '../browser/names.ts'
import { roomName, type Rooms } from '../rooms/names.ts'
import { FilePane } from '../files/FilePane.tsx'
import { focusFile, itemWithKeys, notesKey } from '../files/keys.ts'
import { fileName, type Files } from '../files/names.ts'
import { viewsOfFiles } from '../files/views.ts'
import { focusRoom, RoomHeader, RoomPane } from '../rooms/RoomPane.tsx'
import { giveFrameFocus } from '../plugins/frameFocus.ts'
import { PaneNotes } from '../agents/PaneNotes.tsx'
import './overlays.css'

type FocusCommand = 'focusLeft' | 'focusRight' | 'focusUp' | 'focusDown'

type Call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) => Promise<Methods[M]['result']>

/** The window's stack, for the parts that draw it (the dialog, the mark) and the keys that act on it. One per page, as
 * the focus is. */
const state = {
  project: null as string | null,
  stack: EMPTY as Stack,
  /** Overlays this window's person opened or raised here: shown with the keys when the daemon's stack says so. */
  mine: new Set<number>(),
  /** The views of those that the daemon had on top since: once the stack is drawn as it is by now, nobody waits for them. */
  raised: new Set<number>(),
  /** Views closed here (✕), so the overlay's end reads as this window's. A terminal's close is `closesSent`. */
  closing: new Set<number>(),
  /** How each overlay's program ended, as each change arrives (closed: ended for it, not by itself). A render can see
   * the end and the tab's removal at once, so the tabs it had before may never show the end. */
  exits: new Map<number, boolean>(),
  call: null as Call | null,
  /** The tab on show behind the stack: it gets the keys back when the stack hides, unless a panel covers it. */
  shown: null as number | null,
  panels: null as PanelStore | null,
  connection: () => -1,
  /** The model as the last change left it: a docked entry is shown once it reads as placed. */
  model: () => null as Pick<Model, 'layouts'> | null,
  /** Docked entries opened by key, shown with the keys once the layout places them in their panel. */
  docking: new Map<number, { side: Zone; project: string; w: Win }>(),
}
/** The module's state, for its tests only. */
export const testState = state
const listeners = new Set<() => void>()

function set(stack: Stack): void {
  if (stack === state.stack) return
  state.stack = stack
  for (const l of listeners) l()
}
const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
const getStack = () => state.stack

/** The stack as this window has it now. */
export function useStack(): Stack {
  return useSyncExternalStore(subscribe, getStack)
}

/** The quick terminal's key over the stack, as this device writes it ("⌃`"); null when it has none. */
function hideKey(): string | null {
  return keyOf('overlays', where())
}

/** The terminal in sight behind the stack. */
const behind = (): number | null => uncovered(state.panels, state.shown)

/** Hides every overlay (they keep running); the keys go back to what is on show, as a person's act. */
function hideStack(shown: number | null): void {
  set(hide(state.stack))
  const to = uncovered(state.panels, shown)
  if (to !== null) focusTerminal(to)
  else focus.off()
}

/** Hides every overlay that is in sight, as Esc over them does: for a part that has done what the overlay was open for, or for what
 * the person opened behind them. */
export function hideOverlays(): void {
  if (state.stack.shown) hideStack(state.shown)
}

/** A file the person opened from the shell they type in: over the stack when it is an overlay itself. Else the stack goes
 * out of its way, and this answers false: the file is in the tab row or a panel. */
export function raiseFile(f: Pick<FileInfo, 'id' | 'generation'>, overlays: readonly Overlay[]): boolean {
  const o = overlays.find((x) => 'file' in x && x.file === f.id)
  return raise(o && overlayId(o), (call) => call('files.place', { file: f.id, generation: f.generation, place: 'overlay' }))
}

/** The person opened a file here that is the top overlay already, maybe brought up for them just now: the stack does not change
 * for it, so it is shown now, with the keys. */
export function showTopFile(file: number): void {
  if (!(state.stack.shown && state.stack.keys) && state.stack.top !== null && fileOfId(state.stack.top) === file) showStack()
}

/** A view that comes to the front here is an overlay: the top one is shown, with the keys. `raised`: for the person's click,
 * so the daemon brings it up from under the others, and it is shown as soon as it is on top, whichever comes first. */
export function showView(placement: number, raised: boolean): void {
  const id = -placement
  if (state.stack.top === id) showStack()
  else if (raised) {
    state.mine.add(id)
    // One before this click is not the one it waits for; one that is there and not drawn yet is.
    state.raised.delete(id)
    raisedNow(state.model())
  }
}

/** Notes a view that is on top now of those this window waits for: another one may go over it before React draws that. */
function raisedNow(m: Pick<Model, 'layouts'> | null): void {
  const top = state.project === null ? undefined : m?.layouts[state.project]?.layout.overlays.at(-1)
  if (top && 'placement' in top && state.mine.has(overlayId(top))) state.raised.add(overlayId(top))
}

/** `raiseFile` for the terminal of the person's command for a file, also when they opened it from this window. */
export function raiseCommand(t: Pick<TabInfo, 'terminal' | 'project' | 'file'>, overlays: readonly Overlay[]): boolean {
  const o = overlays.find((x) => 'terminal' in x && x.terminal === t.terminal)
  // A file that is open in a command comes up there, whatever opens its kind now.
  return raise(o && overlayId(o), (call) => call('files.open', { project: t.project, path: t.file?.path ?? '' }))
}

function raise(id: OverlayId | undefined, up: (call: Call) => Promise<unknown>): boolean {
  if (id === undefined) {
    hideOverlays()
    return false
  }
  if (state.stack.top === id) showStack()
  else if (state.call) {
    state.mine.add(id)
    // Closed meanwhile, there is nothing to raise.
    up(state.call).catch(() => state.mine.delete(id))
  }
  return true
}

/** Shows the top overlay again, with the keys: the overlay key, the mark. */
function showStack(): void {
  const s = act(state.stack)
  set(s)
  if (s.top !== null) giveKeys(s.top)
}

/** The keys to the overlay `id`: its terminal, or its view's page (drawn in the overlay's own frame layer, which may
 * draw it only after the dialog shows). */
function giveKeys(id: OverlayId): void {
  const web = pageOfId(id)
  if (web !== null) {
    focus.off()
    return focusWebPage(web)
  }
  const room = roomOfId(id)
  if (room !== null) {
    focus.off()
    return focusRoom(room)
  }
  const file = fileOfId(id)
  if (file !== null) {
    focus.off()
    return focusFile(file)
  }
  const p = placementOf(id)
  if (p === null) return focus.take(id)
  focus.off()
  const page = () => document.querySelector<HTMLIFrameElement>(`dialog.ovl .vframe[data-placement="${p}"] iframe`)
  const give = () => {
    const f = page()
    if (f) giveFrameFocus(f)
  }
  if (page()) give()
  else requestAnimationFrame(give)
}

/** Opens an entry as an overlay, or brings its running one to the top: with the keys, as the person's act here. */
async function openOverlay(w: Win, entry: EntryId): Promise<void> {
  const project = w.project
  if (!project || !state.call) return
  try {
    const { terminal } = await state.call('terminal.openEntry', {
      project: project.id,
      entry,
      cols: viewportHint.cols,
      rows: viewportHint.rows,
    })
    state.mine.add(terminal)
    openedHere.add(terminal)
    // Already on top (its stack had nothing to change): shown now, with the keys.
    const last = w.layout.overlays.at(-1)
    if ((last && overlayId(last)) === terminal || state.stack.top === terminal) {
      set({ shown: true, top: terminal, keys: true })
      focus.take(terminal)
    }
  } catch (e) {
    w.notice(`It did not open. ${refusalWords(e)}`, { error: true })
  }
}

/** What the key for notes does over this overlay; null where it is not the app's. */
function noteOver(top: OverlayId, views: Win['views']): (() => void) | null {
  const file = fileOfId(top)
  if (file !== null) return () => notesKey.press?.(file)
  const view = placementOf(top)
  return view !== null && views.get(view)?.notes ? () => notesKey.item?.(view) : null
}

/** The same in the tab row: on the plugin's item that has the keys as it is pressed. */
function noteInTab(w: Win): (() => void) | null {
  if (![...w.views.values()].some((v) => v.notes)) return null
  return () => {
    const view = itemWithKeys()
    if (view !== null) notesKey.item?.(view)
  }
}

/** The overlay key, and the move-focus keys over an overlay without the keys (they give it the keys). */
export function overlayCommands(w: Win): Pick<CommandHandlers, OverlayCommand> & Partial<Pick<CommandHandlers, FocusCommand>> {
  if (w.guest || !w.project) return { overlays: null, fileNotes: null }
  const overlays = () => {
    const what = pressKey(state.stack)
    if (what === 'hide') hideStack(state.shown)
    else if (what === 'show') showStack()
    else void openOverlay(w, 'quick')
  }
  const s = state.stack
  const note = s.shown && s.top !== null ? noteOver(s.top, w.views) : noteInTab(w)
  const fileNotes =
    note === null
      ? null
      : () => {
          if (!s.shown || s.keys) return note()
          // It opened without the keys: they are its own first, and go on to the note then.
          showStack()
          setTimeout(note)
        }
  if (!s.shown || s.keys || s.top === null) return { overlays, fileNotes }
  return { overlays, fileNotes, focusLeft: showStack, focusRight: showStack, focusUp: showStack, focusDown: showStack }
}

/**
 * An entry's own key. An overlay entry opens, comes to the top, or hides the stack when it is on top and in sight; an
 * entry that opens anywhere else hides the stack first, ends nothing, and opens in sight with the keys. A panel
 * entry opens in its panel, and the window keeps showing its tab.
 */
export function openEntryByKey(w: Win, entry: EntryId, menu: readonly { id: string; place: string }[]): void {
  if (w.guest || !w.project) return
  const e = menu.find((x) => x.id === entry)
  if (!e) return
  if (e.place === 'overlay') {
    const running = w.layout.overlays.flatMap((o) => ('terminal' in o && o.entry === entry ? [o.terminal] : []))[0] ?? null
    const what = pressEntry(state.stack, running)
    if (what === 'hide') return hideStack(state.shown)
    if (running !== null) state.mine.add(running)
    void openOverlay(w, entry)
    return
  }
  if (state.stack.shown) set(hide(state.stack))
  if (e.place === 'left' || e.place === 'bottom' || e.place === 'right') return void openDocked(w, entry, e.place)
  void w.actions.openEntry(entry)
}

/** A panel entry: once the layout places it there, its panel shown and the program picked with the keys (D31 gives
 * no order between the open's answer and that layout). Refused, the panels stay as they were. */
async function openDocked(w: Win, entry: EntryId, side: Zone): Promise<void> {
  const project = w.project
  if (!project || !state.call) return
  try {
    const { terminal } = await state.call('terminal.openEntry', {
      project: project.id,
      entry,
      cols: viewportHint.cols,
      rows: viewportHint.rows,
    })
    openedHere.add(terminal)
    state.docking.set(terminal, { side, project: project.id, w })
    const m = state.model()
    if (m) dockedNow(m)
  } catch (e) {
    w.notice(`It did not open. ${refusalWords(e)}`, { error: true })
  }
}

/** Shows the docked entries the model now places: in their panel, they are shown with the keys; anywhere else (moved
 * or gone), they are let go. */
export function dockedNow(m: Pick<Model, 'layouts'>): void {
  for (const [terminal, d] of state.docking) {
    const l = m.layouts[d.project]?.layout
    if (!l) continue
    if (l[d.side].some((i) => panes(i).includes(terminal))) {
      state.docking.delete(terminal)
      d.w.view.show(terminal)
      d.w.actions.showDocked(`t${terminal}`)
    } else if ([...l.main, ...l.left, ...l.right, ...l.bottom, ...l.overlays].some((i) => panes(i).includes(terminal))) {
      state.docking.delete(terminal)
    }
  }
}

/** How the top overlay ended: from its tab's last state, and whether this window asked for the close. */
/** Notes how each overlay's program ended, from the model as one change left it. */
export function noteExits(m: Pick<Model, 'layouts' | 'tabs'>): void {
  for (const [p, { layout: l }] of Object.entries(m.layouts)) {
    for (const o of l.overlays) {
      if (!('terminal' in o)) continue
      const t = m.tabs[p]?.find((x) => x.terminal === o.terminal)
      if (t?.state.kind === 'exited') state.exits.set(o.terminal, t.state.closed)
    }
  }
}

export function endedOf(terminal: number | null, was: ReadonlyMap<number, TabInfo>, now: ReadonlyMap<number, TabInfo>): Ended | null {
  if (terminal === null) return null
  const here = closesSent.delete(terminal) || state.closing.delete(terminal)
  const t = now.get(terminal) ?? was.get(terminal)
  const closed = t?.state.kind === 'exited' ? t.state.closed : state.exits.get(terminal)
  state.exits.delete(terminal)
  if (closed === undefined) return here ? 'here' : null
  if (!closed) return 'itself'
  return here ? 'here' : 'elsewhere'
}

/** Who opened an overlay, for a header that has not the keys: "claude", "a shell", "another window". */
function openerWords(o: Overlay, tabs: ReadonlyMap<number, TabInfo>): string {
  switch (o.opener.kind) {
    case 'agent': {
      const t = tabs.get(o.opener.terminal)
      return t?.agent?.label ?? t?.title ?? 'an agent'
    }
    case 'shell':
      return 'a shell'
    case 'client':
      return o.opener.connection === state.connection() ? 'this window' : 'another window'
    case 'plugin':
      return 'a plugin'
  }
}

/** The name of an overlay that is not a terminal's. */
export function overlayName(o: Exclude<Overlay, { terminal: number }>, views: ReadonlyMap<number, ViewInfo>, pages: Pages, rooms: Rooms, files: Files): string {
  if ('room' in o) return roomName(rooms.get(o.room))
  if ('file' in o) return fileName(files.get(o.file))
  return 'page' in o ? pageName(pages.get(o.page), o.page) : (views.get(o.placement)?.title ?? '')
}

/** A key typed before the overlay's view has the focus, as the terminal reads it: text, Enter, Backspace, Tab, Esc and
 * Ctrl with a letter (Ctrl+D ends a shell). Null for a key the app's keys took or the terminal acts on itself (copy is no
 * Ctrl+C), or one with Alt or ⌘, arrows and the like: those wait for the view. */
function typedEarly(e: {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  defaultPrevented: boolean
  nativeEvent: KeyboardEvent
}): string | null {
  if (e.defaultPrevented || e.altKey || e.metaKey || e.nativeEvent.isComposing || terminalKey(e.nativeEvent, where()) !== null) return null
  if (e.ctrlKey) return /^Key[A-Z]$/.test(e.code) ? String.fromCharCode(e.code.charCodeAt(3) - 64) : null
  if ([...e.key].length === 1) return e.key
  return EARLY_KEYS[e.key] ?? null
}
const EARLY_KEYS: Record<string, string> = { Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b' }

export function Overlays(): ReactNode {
  const { session, look } = useApp()
  const { overlaySize } = useOwn()
  const w = useWin()
  const { tab: shownTab } = useHere()
  const { project, layout, tabs, views, pages, rooms, files, guest } = w
  const stack = useStack()
  const dialog = useRef<HTMLDialogElement>(null)
  /** The dialog is being closed here (the stack hid, or its top went away), not by the browser. */
  const closingHere = useRef(false)

  // Each change as it arrives, before React draws: an overlay's program that ended, and how.
  useEffect(
    () =>
      session.subscribe(() => {
        const m = session.view.model
        if (!m) return
        noteExits(m)
        dockedNow(m)
        raisedNow(m)
      }),
    [session],
  )

  // What the keys read when they act: this window's session and the tab on show.
  useEffect(() => {
    state.call = (method, params) => session.call(method, params)
    state.model = () => session.view.model
    state.connection = () => session.client?.connection ?? -1
    // With no terminal in the tab row the address falls back to any of the project's, which may be an overlay's own.
    const over = layout.overlays.some((o) => 'terminal' in o && o.terminal === shownTab?.terminal)
    state.shown = over ? null : (shownTab?.terminal ?? null)
    state.panels = w.panelStore
  })

  // Another project: its own stack, hidden until a person shows it (its overlays are in the mark).
  const id = project?.id ?? null
  const before = useRef<{ project: string | null; overlays: readonly Overlay[]; tabs: ReadonlyMap<number, TabInfo> }>({
    project: null,
    overlays: [],
    tabs: new Map(),
  })
  useEffect(() => {
    const was = before.current
    before.current = { project: id, overlays: layout.overlays, tabs }
    if (was.project !== id) {
      state.project = id
      state.mine.clear()
      state.raised.clear()
      const last = layout.overlays.at(-1)
      set(last ? { shown: false, top: overlayId(last), keys: false } : EMPTY)
      return
    }
    const ids = layout.overlays.map(overlayId)
    // One click brings a view up once: a plugin that raises it later does so by itself. So it is for one that another went
    // over before this window drew it; a layout still to be drawn may be the one with it on top.
    const waited = () => {
      if (state.model()?.layouts[id ?? '']?.layout.overlays !== layout.overlays) return
      for (const t of state.raised) state.mine.delete(t)
      state.raised.clear()
    }
    const same = was.overlays.length === ids.length && was.overlays.every((o, i) => overlayId(o) === ids[i])
    if (same) return waited()
    for (const o of was.overlays) if ('terminal' in o && !ids.includes(o.terminal)) dropTypedBefore(o.terminal)
    const s = state.stack
    const ended = s.top !== null && !ids.includes(s.top) ? endedOf(s.top, was.tabs, tabs) : null
    const next = onLayout(s, was.overlays, layout.overlays, { connection: state.connection(), opened: state.mine }, ended)
    for (const t of state.mine) if (!ids.includes(t)) state.mine.delete(t)
    if (next.top !== null && placementOf(next.top) !== null) state.mine.delete(next.top)
    waited()
    set(next)
    if (next.top !== null && next.shown) {
      if (next.keys) giveKeys(next.top)
      else if (next.top !== s.top || !s.shown) focus.off()
    } else if (s.shown && s.top !== null && next.top === null) {
      // The last one closed: what is on show gets the keys back if this window held them and its person or the
      // program ended it; otherwise they stay off until a click.
      const to = uncovered(state.panels, shownTab?.terminal ?? null)
      if (s.keys && (ended === 'here' || ended === 'itself') && to !== null) focus.take(to)
      else focus.off()
    }
  }, [id, layout.overlays, tabs, shownTab])

  // A click in the overlay (its program takes the keys through the focus) gives it the keys.
  useEffect(
    () =>
      focus.onChange(() => {
        const s = state.stack
        // A view's page takes the keys by a click in it, not through the terminals' focus.
        if (s.top !== null && (placementOf(s.top) !== null || pageOfId(s.top) !== null || roomOfId(s.top) !== null || fileOfId(s.top) !== null)) return
        if (s.shown && s.top !== null && !s.keys && focus.terminal === s.top) set({ ...s, keys: true })
        // The tab behind is out of reach while the stack shows: keys handed to it then are a close's or a dialog's
        // hand-back (a ✕ ends the top one, the ask before it closes), and belong to the overlay now on top.
        else if (s.shown && s.keys && s.top !== null && focus.terminal !== null && focus.terminal === behind()) focus.take(s.top)
        else if (s.shown && s.keys && focus.terminal !== s.top) set({ ...s, keys: false })
      }),
    [],
  )

  // The keys read the stack: over an overlay only its own keys and the terminal's act.
  const notes = stack.shown && stack.top !== null && noteOver(stack.top, views) !== null
  useEffect(() => setWhere({ overlay: !stack.shown || stack.top === null ? 'none' : stack.keys ? 'keys' : 'keyless', notes }), [stack, notes])
  useEffect(() => () => setWhere({ overlay: 'none', notes: false }), [])

  const top = stack.shown && stack.top !== null ? (layout.overlays.find((o) => overlayId(o) === stack.top) ?? null) : null
  const topTab = top && 'terminal' in top ? (tabs.get(top.terminal) ?? null) : null
  const topView = top && 'placement' in top ? top.placement : null
  const topPage = top && 'page' in top ? top.page : null
  const topRoom = top && 'room' in top ? top.room : null
  const topFile = top && 'file' in top ? top.file : null
  const open = !guest && top !== null && (topTab !== null || topView !== null || topPage !== null || topRoom !== null || topFile !== null)
  /** The pages of the views in the stack, for Esc from core's own chrome. */
  const handles = useRef(new Map<number, FrameHandle>())
  const overlayViews = useMemo(
    () => layout.overlays.flatMap((o) => ('placement' in o ? [o.placement] : 'file' in o ? viewsOfFiles([o.file], files, views) : [])),
    [layout.overlays, files, views],
  )
  const closeFile = (file: number) => {
    if (stack.top !== null) state.closing.add(stack.top)
    w.actions.closeFile(file)
  }

  const overlayPages = useMemo(() => layout.overlays.flatMap(pagesOf), [layout.overlays])

  // Shown in the top layer: the window behind is inert. showModal focuses the first button (✕), where a space would
  // close the overlay, so the focus moves at once: to the program when the overlay has the keys (its view, or the
  // dialog until the view is made, which then takes them), else to the dialog itself, so typing reaches no program
  // until a click.
  useEffect(() => {
    const d = dialog.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) {
      closingHere.current = true
      // It gives the browser's focus back to what had it when it opened: gone by now (the mark), that is the page itself.
      d.close()
      focusNow()
    }
    if (!open || stack.top === null) return
    // A note the person was writing on what it shows: they go on with it.
    const note = d.querySelector<HTMLElement>('.notebox textarea')
    if (note) return note.focus()
    const view = stack.keys ? d.querySelector<HTMLElement>('.ob-body textarea.xterm-helper-textarea') : null
    if (view) view.focus()
    else d.focus()
    // The view's own focus follows `focus`; re-telling it covers a stack shown again with the same terminal.
    if (stack.keys) giveKeys(stack.top)
  }, [open, stack.keys, stack.top])

  if (guest || !project) return null
  const under = layout.overlays.length - 1
  const size = top ? sizeOf(top, overlaySize) : 90
  const key = hideKey()
  const titleId = top ? `ovl-${overlayId(top)}-t` : undefined
  const below = layout.overlays.slice(0, -1).flatMap((o) => ('terminal' in o ? (tabs.get(o.terminal)?.title ?? []) : overlayName(o, views, pages, rooms, files)))
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- a modal dialog: a click on its backdrop hides it, and Esc must not close it
    <dialog
      ref={dialog}
      className="ovl"
      data-overlay=""
      data-pct={size}
      {...(open && !stack.keys ? { 'data-nokeys': '' } : {})}
      {...({ closedby: 'none' } as object)}
      aria-labelledby={titleId}
      tabIndex={-1}
      style={{ '--pct': size } as CSSProperties}
      title={under > 0 ? `${under} more under it: ${below.join(', ')}` : undefined}
      // Esc is the program's: the dialog never closes on it.
      onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        // Esc in a room closes its pane; in a menu or a question of the room's, only that.
        if (e.key === 'Escape' && topRoom !== null && (e.target as Element).closest('dialog, [popover]') === e.currentTarget) {
          e.preventDefault()
          w.actions.hideRoom(topRoom)
          return
        }
        // The same over a file, after its plugin's page, if one shows it: core's own text has no use for Esc.
        if (e.key === 'Escape' && topFile !== null && (e.target as Element).closest('dialog, [popover]') === e.currentTarget) {
          e.preventDefault()
          const page = handles.current.get(viewsOfFiles([topFile], files, views)[0] ?? -1)
          if (!page) closeFile(topFile)
          else void page.escape().then((used) => !used && closeFile(topFile))
          return
        }
        // And beside a plugin's item, in core's own part of its pane.
        const beside = topView !== null && views.get(topView)?.notes !== undefined && (e.target as Element).closest('dialog, [popover]') === e.currentTarget
        if (e.target !== e.currentTarget && !(e.key === 'Escape' && beside)) return
        // The dialog holds the focus only for a moment: open with the keys, until the program's view is made (it is
        // drawn after the dialog shows); closed, until the terminal it reveals takes the focus (WebKit leaves it on
        // the closed dialog for a frame or more). What is typed meanwhile goes to the terminal with the keys, if any.
        // Esc on core's own chrome over a view: the page hears it first, and when it did not use it the view closes,
        // as the person closing it (its backend hears that).
        if (e.key === 'Escape' && topView !== null) {
          e.preventDefault()
          const view = topView
          const page = handles.current.get(view)
          void (page ? page.escape() : Promise.resolve(false)).then((used) => {
            if (!used) w.actions.closeView(view)
          })
          return
        }
        if (e.key === 'Escape' && topPage !== null) {
          e.preventDefault()
          w.actions.closePage(topPage)
          return
        }
        const to = open ? (stack.keys && topTab ? topTab.terminal : null) : focus.terminal
        const data = to === null ? null : typedEarly(e)
        if (e.key === 'Escape') e.preventDefault()
        if (data === null || to === null) return
        e.preventDefault()
        typeBeforeView(to, data)
      }}
      onClose={() => {
        // Closed by the browser, not here: the stack is out of sight, so it is hidden.
        if (closingHere.current) closingHere.current = false
        else if (state.stack.shown) set(hide(state.stack))
      }}
      onClick={(e) => {
        // A click on the dimmed window (the dialog's backdrop) hides the whole stack.
        if (e.target !== e.currentTarget) return
        const r = e.currentTarget.getBoundingClientRect()
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) hideStack(shownTab?.terminal ?? null)
      }}
      onPointerDown={(e) => {
        const target = e.target as Element
        if (open && !stack.keys && target !== e.currentTarget && !target.closest('button')) showStack()
      }}
    >
      {open && top && topView !== null ? (
        <>
          {Array.from({ length: Math.min(under, 2) }, (_, i) => (
            <span key={i} className="pile" aria-hidden="true" />
          ))}
          <ViewPane
            v={views.get(topView)}
            placement={topView}
            closable
            titleId={titleId}
            onClose={() => stack.top !== null && state.closing.add(stack.top)}
            extra={
              <>
                {under > 0 ? <span className="al-sr">, {under} more under it</span> : null}
                {stack.keys ? null : (
                  <span className="nokeys" title="It opened without the keys, so your typing stayed where it was. Click it to type here.">
                    from {openerWords(top, tabs)} · click to type
                  </span>
                )}
                {views.get(topView)?.overlayType ? <ActionGroups place="overlayToolbar" target={{ overlay: views.get(topView)!.overlayType! }} /> : null}
                {/* No "<key> hides" here: that is the quick terminal's key, a terminal overlay's hint. */}
              </>
            }
            within={(page) => <div className="ob-body">{page}</div>}
          />
        </>
      ) : null}
      {open && top && topPage !== null ? (
        <>
          {Array.from({ length: Math.min(under, 2) }, (_, i) => (
            <span key={i} className="pile" aria-hidden="true" />
          ))}
          <PageHeader
            page={topPage}
            titleId={titleId}
            onClose={() => stack.top !== null && state.closing.add(stack.top)}
            extra={
              <>
                {under > 0 ? <span className="al-sr">, {under} more under it</span> : null}
                {stack.keys ? null : (
                  <span className="nokeys" title="It opened without the keys, so your typing stayed where it was. Click it to type here.">
                    from {openerWords(top, tabs)} · click to type
                  </span>
                )}
              </>
            }
          />
          <div className="ob-body">
            <PagePlace page={topPage} />
          </div>
        </>
      ) : null}
      {open && top && topRoom !== null ? (
        <>
          {Array.from({ length: Math.min(under, 2) }, (_, i) => (
            <span key={i} className="pile" aria-hidden="true" />
          ))}
          <RoomHeader
            room={topRoom}
            titleId={titleId}
            onClose={() => stack.top !== null && state.closing.add(stack.top)}
            extra={under > 0 ? <span className="al-sr">, {under} more under it</span> : null}
          />
          <div className="ob-body">
            <RoomPane key={topRoom} room={topRoom} titled={false} />
          </div>
        </>
      ) : null}
      {open && top && topFile !== null ? (
        <>
          {Array.from({ length: Math.min(under, 2) }, (_, i) => (
            <span key={i} className="pile" aria-hidden="true" />
          ))}
          <FilePane
            key={topFile}
            file={topFile}
            held="over"
            titleId={titleId}
            onClose={() => stack.top !== null && state.closing.add(stack.top)}
            extra={
              <>
                {under > 0 ? <span className="al-sr">, {under} more under it</span> : null}
                {stack.keys ? null : (
                  <span className="nokeys" title="It opened without the keys, so your typing stayed where it was. Click it to give it the keys.">
                    from {openerWords(top, tabs)} · click to use
                  </span>
                )}
              </>
            }
          />
        </>
      ) : null}
      <PageLayer pages={overlayPages} under={UNDER_CORE_DIALOGS} className="ovl-layer" />
      <ViewLayer
        placements={overlayViews}
        under={UNDER_CORE_DIALOGS}
        className="ovl-layer"
        // An Esc the page did not use, with the keys in the page: the view closes, as on core's chrome.
        onEscape={(p) => {
          const file = views.get(p)?.file?.file
          if (file === undefined) w.actions.closeView(p)
          else closeFile(file)
        }}
        handle={(p, h) => {
          if (h) handles.current.set(p, h)
          else handles.current.delete(p)
        }}
      />
      {open && top && topTab ? (
        <>
          {Array.from({ length: Math.min(under, 2) }, (_, i) => (
            <span key={i} className="pile" aria-hidden="true" />
          ))}
          {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header line of buttons, not a form's fieldset */}
          <div className="fh" role="group" aria-labelledby={titleId}>
            {topTab.agent ? <span className="agent">{topTab.agent.label}</span> : <KindMark kind={topTab.kind} />}
            <span className="t" id={titleId}>
              {topTab.title}
            </span>
            <RoomSign terminal={topTab.terminal} />
            {under > 0 ? <span className="al-sr">, {under} more under it</span> : null}
            {stack.keys ? null : (
              <span className="nokeys" title="It opened without the keys, so your typing stayed where it was. Click it to type here.">
                from {openerWords(top, tabs)} · click to type
              </span>
            )}
            <span className="sp" />
            <FrameButtons tab={topTab} />
            {key ? (
              <span className="k" title="Hides every overlay; they keep running">
                {key} hides
              </span>
            ) : null}
            <button
              type="button"
              className="fx"
              aria-label={`Close ${topTab.title} (ends it)`}
              title={`Close: ends ${topTab.title}.${key ? ` To hide instead: ${key} or a click outside.` : ' To hide instead: a click outside.'}`}
              onClick={() => w.actions.close([topTab.terminal])}
            >
              <Icon name="close" />
            </button>
          </div>
          <div className="ob-body">
            <PaneNotes key={topTab.terminal} tab={topTab} project={project.id} />
            <TerminalView
              key={topTab.terminal}
              session={session}
              tab={topTab}
              owner
              look={look}
              folder={project.folder ?? null}
              active
              onClose={(t) => w.actions.close([t.terminal])}
              onPath={(path, line) => w.actions.openPath(topTab.project, path, line, true)}
            />
          </div>
        </>
      ) : null}
    </dialog>
  )
}

/** Shows the stack from the mark: a person's act. */
export function showFromMark(): void {
  showStack()
}
