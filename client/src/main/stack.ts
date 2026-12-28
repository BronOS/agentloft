// The overlay stack as this window sees it: whether it is shown, which overlay is on top, and whether that one has the
// keys. Pure: it says what to do, Overlays.tsx does it. The stack's order is the daemon's (the last one is on top);
// whether it is shown here, and who has the keys, is this window's own.

import type { Overlay, TabInfo } from '@agentloft/sdk/protocol.gen.ts'

/**
 * An overlay's id in the stack: its terminal's id, its plugin view's placement negated, its page's id past every
 * terminal's (ids are at most 2^32 - 1), its room's past every page's, or its file's past every room's. All are numbered from 1, so they never meet, and the stack's rules read the
 * same for each.
 */
export type OverlayId = number

const PAGES = 2 ** 32
const ROOMS = 2 ** 33
const FILES = 2 ** 34
export const overlayId = (o: Overlay): OverlayId => ('terminal' in o ? o.terminal : 'placement' in o ? -o.placement : 'page' in o ? PAGES + o.page : 'room' in o ? ROOMS + o.room : FILES + o.file)

/** The page of a page's overlay id; null for any other. */
export const pageOfId = (id: OverlayId): number | null => (id > PAGES && id < ROOMS ? id - PAGES : null)

/** The room of a room's overlay id; null for any other. */
export const roomOfId = (id: OverlayId): number | null => (id > ROOMS && id < FILES ? id - ROOMS : null)

/** The file of a file's overlay id; null for any other. */
export const fileOfId = (id: OverlayId): number | null => (id > FILES ? id - FILES : null)

/** The placement of a view's overlay id; null for any other. */
export const placementOf = (id: OverlayId): number | null => (id < 0 ? -id : null)

export type Stack = { shown: boolean; top: OverlayId | null; keys: boolean }

export const EMPTY: Stack = { shown: false, top: null, keys: false }

/** How the top overlay ended: closed by this window's person, by its program, or by someone else. */
export type Ended = 'here' | 'itself' | 'elsewhere'

/** The overlay key: hide the stack, show its top one again (a person's act: with the keys), or open the quick terminal. */
export function pressKey(s: Stack): 'hide' | 'show' | 'openQuick' {
  if (s.top === null) return 'openQuick'
  return s.shown ? 'hide' : 'show'
}

/**
 * An overlay entry's own key, with the terminal it runs (`null`: not running): open it, bring it to the top, or hide
 * the stack when it is already on top and in sight.
 */
export function pressEntry(s: Stack, running: number | null): 'hide' | 'raise' | 'open' {
  if (running === null) return 'open'
  return s.shown && s.top === running ? 'hide' : 'raise'
}

/** A person's act here showed the stack or opened an overlay: the top one is shown, with the keys. */
export function act(s: Stack): Stack {
  return s.top === null ? EMPTY : { ...s, shown: true, keys: true }
}

/** Hidden: every overlay keeps running, none has the keys. */
export function hide(s: Stack): Stack {
  return { ...s, shown: false, keys: false }
}

/**
 * The daemon's stack changed. `me`: this window's connection and the terminals its person opened here; `ended`: how the
 * old top one ended, when it did.
 * - A new top that this window's person opened is shown, with the keys; so is one it raised from below.
 * - One a program or an agent opened pops up without the keys: they stay where they were until a click.
 * - One another window opened only adds to the mark: nothing here is shown or loses the keys for it, except that a top
 *   overlay in sight that is covered loses them (they never go to one out of sight).
 * - When the top one closed, the one revealed gets the keys if this window had them there and its person closed it or
 *   its program ended by itself; closed by another window or the opener, the keys stay off until a click.
 */
export function onLayout(
  s: Stack,
  before: readonly Overlay[],
  after: readonly Overlay[],
  me: { connection: number; opened: ReadonlySet<number> },
  ended: Ended | null,
): Stack {
  const top = after.at(-1) ?? null
  if (top === null) return EMPTY
  const id = overlayId(top)
  const was = new Set(before.map(overlayId))
  if (!was.has(id)) {
    const o = top.opener
    if (me.opened.has(id) || (o.kind === 'client' && o.connection === me.connection)) {
      return { shown: true, top: id, keys: true }
    }
    if (o.kind === 'client') return { shown: s.shown, top: id, keys: false }
    return { shown: true, top: id, keys: false }
  }
  if (id === s.top) return s
  const oldTopGone = s.top !== null && !after.some((x) => overlayId(x) === s.top)
  if (oldTopGone) {
    const keys = s.shown && s.keys && (ended === 'here' || ended === 'itself')
    return { shown: s.shown, top: id, keys }
  }
  // Raised from below: by this window's person (an entry's key), shown with the keys; by anyone else, shown where the
  // stack was, without them.
  if (me.opened.has(id)) return { shown: true, top: id, keys: true }
  return { shown: s.shown, top: id, keys: false }
}

/** An overlay's size in percent of the window: its opener's, else the setting's, kept within 40 to 100. */
export function sizeOf(o: Pick<Overlay, 'size'>, setting: number): number {
  return Math.min(100, Math.max(40, Math.round(o.size ?? setting)))
}

/**
 * What the mark in the bar counts: the overlays out of sight, which is all of them while the stack is hidden and none
 * while it is shown (its header tells the ones under the top), and whether one of those needs the person.
 */
export function outOfSight(
  s: Stack,
  overlays: readonly Overlay[],
  tabs: ReadonlyMap<number, TabInfo>,
  needsYou: (t: TabInfo) => boolean,
): { count: number; needs: boolean } {
  const hidden = s.shown ? [] : overlays
  const needs = hidden.some((o) => {
    const t = 'terminal' in o ? tabs.get(o.terminal) : undefined
    return t !== undefined && needsYou(t)
  })
  return { count: hidden.length, needs }
}
