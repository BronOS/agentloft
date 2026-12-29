// One window's panels in one project: the rules of shown.ts over the daemon's layout, with what is on its way (a move
// shows at once and never jumps back) and what a person has not seen yet. Kept in the browser's storage (sizes.ts).
// Whether an open panel is in sight is room.ts's answer, from the window's size: a panel with no room for it is as open as
// before, so it comes back by itself. What a person has over the centre is this page's alone, and so is the one thing a
// phone shows, which changes nothing of what a wide window does.

import type { ProjectId, Zone } from '@agentloft/sdk/protocol.gen.ts'
import { AT, fit, isPhone, lineAt, startAt, type Fit, type Least, type Size } from './room.ts'
import { browserStore, loadPanels, savePanels, sizesFor, type KeyStore } from './sizes.ts'
import { drawn, hide, moved, NO_PANELS, setOpen, settle, show, sideOf, SIDES, staysPut, type Lists, type Move, type Panel, type Panels } from './shown.ts'

export interface PanelState {
  sides: Panels
  /** Came, or loaded again, while something else had to stay on show: marked until shown. */
  news: ReadonlySet<string>
  /** The part of its panel each thing takes, by key. */
  shares: Readonly<Record<string, number>>
  /** Where each panel's line sits along the window (room.ts). */
  at: Readonly<Record<Zone, number>>
  /** The panels that stay beside the centre whatever the room. */
  pins: ReadonlySet<Zone>
  /** Beside the centre, over it or away; null: hidden. */
  where: Fit
  /** The thing the person asked for last: on a phone, the one that is shown. */
  front: string | null
  phone: boolean
}

/** What is in sight of a panel, in the strip's order. */
export function inSight(p: PanelState, side: Zone): string[] {
  const where = p.where[side]
  if (where !== 'beside' && where !== 'over') return []
  if (!p.phone) return drawn(p.sides[side])
  return p.front !== null && p.sides[side].keys.includes(p.front) ? [p.front] : []
}

/** Whether a panel, an empty one too, is in sight. */
export const isSeen = (p: PanelState, side: Zone) => p.where[side] === 'beside' || p.where[side] === 'over'

/** What a panel over the centre shows; nothing while there is none. */
export const overCentre = (p: PanelState): string[] => SIDES.flatMap((s) => (p.where[s] === 'over' ? inSight(p, s) : []))

/** Whether a panel covers all of the centre: on a phone. In a wide window one over it leaves a part in sight. */
export const coversAll = (p: PanelState): boolean => p.phone && SIDES.some((s) => p.where[s] === 'over')

/** Nothing in any panel: a guest's, or with no project. */
export const NO_PANEL_STATE: PanelState = {
  sides: NO_PANELS,
  news: new Set(),
  shares: {},
  at: AT,
  pins: new Set(),
  where: { left: null, bottom: null, right: null },
  front: null,
  phone: false,
}

export interface PanelStore {
  readonly state: PanelState
  /** The state as this layout has it, for drawing; nothing is kept. `rev`: the layout's. */
  at(lists: Lists, rev: number): PanelState
  /** The window's layout is this one now. `used`: the project has been in use, so a panel that comes from here on is new. The
   * daemon counts its revs anew at each start: at rev 0 only what the project holds tells it from one just added. */
  settle(lists: Lists, rev: number, used?: boolean): void
  /** The window has this size now, and the centre keeps this much of it. */
  room(size: Size, least: Least): void
  /** A person's own act: puts a panel in sight or away; without `open`, the other of the two. With no room for it, it
   * comes over the centre. */
  panel(side: Zone, open?: boolean): void
  /** A panel opens for something that is not the person's doing: beside the centre, once there is room. */
  reveal(side: Zone): void
  /** Puts away the panel over the centre; it stays open, and is beside the centre once there is room. */
  putAway(): void
  /** Keeps a panel beside the centre whatever the room, or lets it make room again. */
  pin(side: Zone, on: boolean): void
  /** Moves a panel's line, as far as it may go. Put where it starts, it follows the window's width again. */
  resize(side: Zone, at: number): void
  /** Where a panel's line starts in the window as it is now. */
  start(side: Zone): number
  /** A person's own act: shows the thing in its panel. One no panel holds yet is shown once one does. */
  show(key: string, beside?: boolean): void
  /** Something that came by itself. `open`: a hidden panel opens for it, if every panel in sight keeps its place then.
   * `typing`: whether the person types in what the panel shows; that stays then, and the new one is marked, as is one in a
   * panel out of sight. */
  quiet(key: string, o: { open: boolean; typing(side: Zone, on: readonly string[]): boolean }): void
  hide(key: string): void
  only(key: string): void
  /** Moves a thing in front of `before` (null: last) in a panel's strip; what was shown is shown there. Answers the
   * function that settles it with the move's rev (null: refused). */
  move(key: string, to: Zone, before: string | null): (rev: number | null) => void
  /** Whether that move leaves everything as it is. */
  stays(key: string, to: Zone, before: string | null): boolean
  share(shares: Readonly<Record<string, number>>): void
  subscribe(cb: () => void): () => void
  /** Told the thing a fourth one took the place of. */
  onMadeRoom(cb: (key: string) => void): () => void
}

type Kept = PanelState & { lists: Lists; rev: number; moves: readonly Move[]; decided: boolean; over: Zone | null }

/** A window with room for everything, until it says its size. */
const ROOMY: Size = { width: 1e5, height: 1e5, head: 0 }

const EMPTY: Lists = { left: [], bottom: [], right: [] }
/** Whether a key names a plugin's view. */
const isView = (key: string) => key.startsWith('v')
const listed = (p: Panels): Lists => ({ left: p.left.keys, bottom: p.bottom.keys, right: p.right.keys })

/** `focused`: the thing with the keys as the window opened, shown first where nothing is remembered. */
export function createPanelStore(o: { project: ProjectId; focused: string | null; store?: KeyStore | null; size?: Size; least?: Least }): PanelStore {
  const storage = o.store === undefined ? browserStore() : o.store
  const saved = loadPanels(o.project, storage)
  const lines = sizesFor(o.project, storage)
  /** The plugins' views this browser has seen in the panels, or on a button marked as new; null: it never looked. */
  let known = saved.known === undefined ? null : new Set(saved.known)
  let size = o.size ?? ROOMY
  let least = o.least ?? { on: true, width: 0, height: 0 }
  /** Where a line sits: where the person put it, else where it starts in a window of this width. */
  const line = (side: Zone) => lines.get(side, startAt(side, size.width))
  let now: Kept = {
    ...NO_PANEL_STATE,
    shares: saved.shares,
    pins: new Set(SIDES.filter((s) => saved.pinned.includes(s))),
    at: { left: line('left'), bottom: line('bottom'), right: line('right') },
    phone: isPhone(size),
    over: null,
    lists: EMPTY,
    rev: -1,
    moves: [],
    decided: false,
  }
  /** Asked for before any panel held it. */
  let wanted: string | null = null
  const listeners = new Set<() => void>()
  const madeRoom = new Set<(key: string) => void>()

  const sizing = (k: Kept) => ({
    size,
    least,
    at: k.at,
    strips: new Set(SIDES.filter((s) => k.sides[s].keys.length)),
    open: new Set(SIDES.filter((s) => k.sides[s].open)),
    pins: k.pins,
    over: k.over,
  })
  /** `k` with each panel where the window's size puts it. Over the centre: only while there is no room beside it, and on a
   * phone while the one thing it shows is there. */
  const placed = (k: Kept): Kept => {
    const phone = isPhone(size)
    // Into a phone's width or out of it: the centre is in sight.
    if (phone !== k.phone) k = { ...k, phone, over: null }
    if (phone && k.over !== null) {
      const { keys } = k.sides[k.over]
      // An empty one shows what comes into it.
      if (k.front === null && keys.length) k = { ...k, front: keys.at(-1)! }
      else if (k.front !== null && !keys.includes(k.front)) k = { ...k, over: null }
    }
    // The left one's start is a width, so its part of the window is another one in another window.
    if (k.sides.left.open && k.at.left !== line('left')) k = { ...k, at: { ...k.at, left: line('left') } }
    const where = fit(sizing(k))
    if (k.over !== null && where[k.over] !== 'over') k = { ...k, over: null }
    return SIDES.every((s) => where[s] === k.where[s]) ? k : { ...k, where }
  }

  const set = (next: Kept) => {
    next = placed(next)
    const seen = SIDES.flatMap((s) => inSight(next, s))
    if (seen.some((k) => next.news.has(k))) next = { ...next, news: new Set([...next.news].filter((k) => !seen.includes(k))) }
    const was = now
    now = next
    if (was.sides !== now.sides || was.shares !== now.shares || was.pins !== now.pins || was.news !== now.news) save()
    for (const l of listeners) l()
  }
  const save = () => {
    // Before anything was in a panel there is nothing of this project's to say, and what is stored stays.
    if (!now.decided) return
    const all = SIDES.flatMap((s) => now.sides[s].keys)
    savePanels(
      o.project,
      {
        // One that emptied and hid itself was not hidden by the person: what comes there next shows at the next start.
        hidden: SIDES.filter((s) => !now.sides[s].open && now.sides[s].keys.length > 0),
        on: Object.fromEntries(SIDES.map((s) => [s, [...now.sides[s].on]])),
        shares: Object.fromEntries(Object.entries(now.shares).filter(([k]) => all.includes(k))),
        pinned: [...now.pins],
        // One still marked is as new at the next start.
        known: all.filter((k) => isView(k) && !now.news.has(k)),
      },
      storage,
    )
  }

  /** `k` with this layout: the moves it holds are done, each panel agrees with what is in it. */
  const follow = (k: Kept, lists: Lists, rev: number): Kept => {
    const moves = k.moves.filter((m) => m.rev === undefined || rev < m.rev)
    const l = moves.reduce(moved, lists)
    if (!k.decided && SIDES.some((s) => l[s].length)) {
      // The first layout that holds something decides which panels show: all that do, but those hidden here last time. A
      // plugin's view that came since this browser last looked (switched on in Settings, mostly) opens nothing (ADR 0072).
      const news = new Set(known === null ? [] : SIDES.flatMap((s) => l[s]).filter((x) => isView(x) && x !== o.focused && !known!.has(x)))
      const first = (s: Zone): Panel => {
        if (k.sides[s].open || !l[s].length) return settle(s, k.sides[s], l[s])
        const kept = (saved.on[s] ?? []).filter((x) => l[s].includes(x))
        const was: Panel = { open: true, on: kept, keys: l[s] }
        // The window's address names what it was opened for: that shows too, whatever was shown here last time.
        const on = o.focused !== null && l[s].includes(o.focused) && !kept.includes(o.focused) ? show(s, was, o.focused).panel.on : kept
        const one = on.length ? on : l[s].filter((x) => !news.has(x)).slice(0, 1)
        return { open: one.length > 0 && !saved.hidden.includes(s), on: one, keys: l[s] }
      }
      const next = placed({ ...k, lists, rev, moves, decided: true, sides: { left: first('left'), bottom: first('bottom'), right: first('right') } })
      const seen = SIDES.flatMap((s) => inSight(next, s))
      return { ...next, news: new Set([...k.news, ...news].filter((x) => !seen.includes(x))) }
    }
    const sides = { left: settle('left', k.sides.left, l.left), bottom: settle('bottom', k.sides.bottom, l.bottom), right: settle('right', k.sides.right, l.right) }
    const same = SIDES.every((s) => sides[s] === k.sides[s])
    return placed({ ...k, lists, rev, moves: moves.length === k.moves.length ? k.moves : moves, sides: same ? k.sides : sides })
  }
  const change = (side: Zone, to: Panel, more: Partial<Kept> = {}) => set({ ...now, sides: { ...now.sides, [side]: to }, ...more })
  const showIn = (side: Zone, key: string, beside: boolean, more: Partial<Kept> = {}) => {
    const r = show(side, now.sides[side], key, beside)
    change(side, r.panel, more)
    if (r.dropped !== null) for (const cb of madeRoom) cb(r.dropped)
  }
  /** A person's own act on a thing in a panel: it is in sight after it. */
  const showNow = (key: string, beside = false) => {
    const side = sideOf(now.sides, key)
    if (!side) return false
    // Asked for: over the centre, unless there is room (`placed`).
    const here = { front: key, over: side }
    // On show already, it stays as it is, with what is beside it; on a phone only that one thing changes.
    if (now.phone || drawn(now.sides[side]).includes(key)) set({ ...now, ...here })
    else showIn(side, key, beside, here)
    return true
  }
  /** What a panel comes into sight with on a phone: the thing last asked for there, else the one it shows. */
  const frontOf = (side: Zone): string | null => {
    const { on, keys } = now.sides[side]
    if (now.front !== null && keys.includes(now.front)) return now.front
    return on.findLast((k) => keys.includes(k)) ?? keys[0] ?? null
  }

  return {
    get state() {
      return now
    },
    at: (lists, rev) => follow(now, lists, rev),
    settle(lists, rev, used = rev > 0) {
      const was = now
      const next = follow(now, lists, rev)
      if (next.sides !== now.sides || next.moves !== now.moves || next.decided !== now.decided) set(next)
      else now = next
      // Nothing in any panel, in a project that has been in use: what comes from here on is new.
      if (!now.decided && known === null && used) {
        known = new Set()
        savePanels(o.project, { known: [] }, storage)
      }
      if (wanted !== null && showNow(wanted)) wanted = null
      // A plugin's view that came by itself and is not in sight; one a person opened is shown right after, and says so.
      const quiet = was.decided ? SIDES.flatMap((s) => now.sides[s].keys.filter((k) => isView(k) && sideOf(was.sides, k) === null && !inSight(now, s).includes(k))) : []
      if (quiet.length) set({ ...now, news: new Set([...now.news, ...quiet]) })
    },
    room(to, keep) {
      size = to
      least = keep
      const next = placed(now)
      // Once the person set the left one's width, most sizes of a window being resized change nothing here.
      if (next !== now) set(next)
    },
    panel(side, open) {
      const p = now.sides[side]
      const seen = isSeen(now, side)
      const want = open ?? !seen
      if (want) {
        if (seen) return
        // On a phone, only what covers the centre changes; so it does for a panel that is open but had no room.
        if (now.phone || p.open) return set({ ...now, over: side, front: frontOf(side) })
        return change(side, setOpen(p, true), { over: side, front: frontOf(side) })
      }
      // Over the centre it is only put away: it comes back with the room. An empty one has nothing to come back for.
      if (now.phone || (now.where[side] === 'over' && p.keys.length)) return void (now.over === side && set({ ...now, over: null }))
      if (p.open) change(side, setOpen(p, false))
    },
    reveal(side) {
      if (!now.sides[side].open) change(side, setOpen(now.sides[side], true))
    },
    putAway() {
      const side = now.over
      if (side === null) return
      if (now.phone || now.sides[side].keys.length) set({ ...now, over: null })
      else change(side, setOpen(now.sides[side], false), { over: null })
    },
    pin(side, on) {
      if (now.pins.has(side) === on) return
      const pins = new Set(now.pins)
      if (on) pins.add(side)
      else pins.delete(side)
      // Let go with no room for it: over the centre, where the person still has it.
      set({ ...now, pins, over: on ? null : side, front: frontOf(side) })
    },
    resize(side, at) {
      const next = lineAt(sizing(now), side, at)
      if (next === startAt(side, size.width)) lines.clear(side)
      else if (next === now.at[side]) return
      else lines.set(side, next)
      set({ ...now, at: { ...now.at, [side]: next } })
    },
    start: (side) => startAt(side, size.width),
    show(key, beside) {
      wanted = showNow(key, beside) ? null : key
    },
    quiet(key, { open, typing }) {
      const side = sideOf(now.sides, key)
      if (!side) return
      const p = now.sides[side]
      if (inSight(now, side).includes(key)) return
      const mark = () => set({ ...now, news: new Set(now.news).add(key) })
      if (now.phone || (p.open ? !isSeen(now, side) || typing(side, drawn(p)) : !open)) return mark()
      if (!p.open) {
        const { where } = placed({ ...now, sides: { ...now.sides, [side]: show(side, p, key).panel } })
        if (where[side] !== 'beside' || SIDES.some((s) => now.where[s] === 'beside' && where[s] !== 'beside')) return mark()
      }
      showIn(side, key, false)
    },
    hide(key) {
      const side = sideOf(now.sides, key)
      if (!side) return
      const rest = hide(now.sides[side], key)
      // The last thing over the centre, or the one a phone shows: put away, not hidden.
      if (now.phone || (now.where[side] === 'over' && !rest.open)) return void (inSight(now, side).includes(key) && set({ ...now, over: null }))
      change(side, rest)
    },
    only(key) {
      const side = sideOf(now.sides, key)
      if (!side) return
      if (now.phone) showNow(key)
      else change(side, { ...now.sides[side], open: true, on: [key] }, { over: side, front: key })
    },
    move(key, to, before) {
      const from = sideOf(now.sides, key)
      if (!from) return () => {}
      const was = drawn(now.sides[from]).includes(key)
      const covers = now.phone && inSight(now, from).includes(key)
      const move: Move = { key, to, before }
      const elsewhere = from !== to
      const { [key]: _, ...rest } = now.shares
      const next = follow({ ...now, moves: [...now.moves, move] }, now.lists, now.rev)
      set(elsewhere ? { ...next, shares: rest } : next)
      const follows = () => {
        const side = sideOf(now.sides, key)
        if (!elsewhere || !side) return
        // On a phone, what a wide window shows of it goes with it too, unseen.
        if (now.phone && was && !drawn(now.sides[side]).includes(key)) showIn(side, key, false)
        if (now.phone ? covers : was) showNow(key)
      }
      follows()
      return (rev) => {
        // The answer and the layout that holds the move come in either order.
        const moves = rev === null ? now.moves.filter((m) => m !== move) : now.moves.map((m) => (m === move ? { ...m, rev } : m))
        set(follow({ ...now, moves }, now.lists, now.rev))
        if (rev === null) follows()
      }
    },
    stays: (key, to, before) => staysPut(listed(now.sides), key, to, before),
    share(shares) {
      set({ ...now, shares: { ...now.shares, ...shares } })
    },
    subscribe(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    onMadeRoom(cb) {
      madeRoom.add(cb)
      return () => void madeRoom.delete(cb)
    },
  }
}
