// The keys and an open file: which one holds them, and giving them to one, whatever shows it. A plugin's page is drawn
// in the window's frame layer, outside its pane, and says there whose file it shows (`data-file`).

import type { FileId, PlacementId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { giveFrameFocus, giveStandInFocus } from '../plugins/frameFocus.ts'
import { focus } from '../terminal/focus.ts'

/** The open file whose pane or page holds the keys now, if one does. */
export function fileWithKeys(): number | null {
  const f = document.activeElement?.closest<HTMLElement>(':is(.file, .vframe)[data-file]')?.dataset.file
  return f === undefined ? null : Number(f)
}

/** The file the person gave the keys to last, until its content has them. `tried`: its pane has had its turn. */
let waiting: { file: FileId; tried: boolean } | null = null

/** Gives a file the keys, as the person's act here: they scroll what it shows, or go to its plugin's page. */
export function focusFile(file: FileId): void {
  // No terminal has them now: one drawn anew, as when another window closes this file, must not take them.
  focus.off()
  const mine = { file, tried: false }
  const had = document.activeElement
  waiting = mine
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (waiting !== mine) return
      // The person went to its notes meanwhile: they type there.
      const at = document.activeElement
      if (at !== had && at?.closest('.notes, .notebox')) return void (waiting = null)
      mine.tried = true
      give(file)
    }),
  )
}

function give(file: FileId): void {
  const page = document.querySelector<HTMLIFrameElement>(`.vframe[data-file="${file}"]:not([hidden]) iframe:not([hidden])`)
  // One whose pane is closing is `inert`, and would be typed in all the same if it was given the keys.
  if (page && !page.inert) return giveFrameFocus(page)
  const body = document.querySelector<HTMLElement>(`.file[data-file="${file}"] > .fbody, .file[data-file="${file}"] > .fwith > .fbody`)
  if (body) giveStandInFocus(body)
}

/** A file's content is drawn now: the keys on their way to it go there, unless the person took them elsewhere since. */
export function contentDrawn(file: FileId): void {
  if (waiting?.file !== file || !waiting.tried) return
  waiting = null
  const at = document.activeElement
  if (at === null || at === document.body || at.matches('dialog.ovl') || fileWithKeys() === file) give(file)
}

/** The key for a note on a file, or on a plugin's item, once what keeps their notes is here (notes/desk.ts and
 * ../plugins/notes/desk.ts, each fetched with the first of them). */
export const notesKey = { press: null as ((file: FileId) => void) | null, item: null as ((placement: PlacementId) => void) | null }

/** The plugin's item in the tab row whose pane or page holds the keys; the one on show when no terminal has them. */
export function itemWithKeys(): PlacementId | null {
  const items = [...document.querySelectorAll<HTMLElement>('.pane.view [data-item]')].map((el) => Number(el.dataset.item))
  const at = document.activeElement?.closest<HTMLElement>('.vframe[data-placement], [data-item]')
  const mine = Number(at?.dataset.item ?? at?.dataset.placement)
  if (items.includes(mine)) return mine
  return !at && focus.terminal === null && items.length === 1 ? items[0]! : null
}

/** Whether the person types in this terminal here: it has the window's keys, and nothing else on the page took them. */
export function typesIn(terminal: TerminalId): boolean {
  return focus.terminal === terminal && !!document.activeElement?.closest(`[data-terminal="${terminal}"]`)
}
