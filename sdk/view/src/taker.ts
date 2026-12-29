// The person's notes on what a page shows, between the page and the window: a file's (`view.file.takeNotes`) and an item's
// (`view.takeNotes`). The page tells what is selected and where the notes are; it never has what they say. What the page
// tells of moved notes waits 100 ms for more of it.

import type { NoteReports, NoteTaker, PageBox } from './types.ts'

/** How long what moved waits for what moves next. */
const TELL_AFTER = 100

/** The longest quote of a passage, in characters. */
export const MAX_QUOTE = 4000

type Moved<P> = readonly (({ readonly id: number } & P) | { readonly id: number; readonly gone: true })[]

/** What the page sends about the notes. */
export type NotesOut<P> =
  /** Whether the page takes notes. */
  | { t: 'takesNotes'; on: boolean }
  | { t: 'selected'; passage: P | null; at?: PageBox }
  | { t: 'moved'; notes: Moved<P> }
  | { t: 'pressed'; id: number }

export interface NotesSide<P, N extends P & { readonly id: number; readonly number: number }> {
  take(page: NoteTaker<N>): NoteReports<P>
  /** The person's notes; null: none are written here. */
  notes(notes: readonly N[] | null): void
  /** The person wants to see this note's text. */
  reveal(id: number): void
  /** What waits is told now. */
  tell(): void
}

/** `cut`: a passage as it is sent, with nothing else the page put in it. */
export function notesSide<P extends object, N extends P & { readonly id: number; readonly number: number }>(send: (m: NotesOut<P>) => void, cut: (p: P) => P): NotesSide<P, N> {
  let taker: NoteTaker<N> | undefined
  let notes: readonly N[] | null = null
  let moved: Moved<P> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const tell = () => {
    clearTimeout(timer)
    timer = undefined
    if (moved === undefined) return
    send({ t: 'moved', notes: moved })
    moved = undefined
  }
  return {
    take(page) {
      taker = page
      send({ t: 'takesNotes', on: true })
      page.show(notes)
      // One that is replaced, or done, has nothing more to tell.
      const mine = () => taker === page && notes !== null
      const dispose = () => {
        if (taker !== page) return
        tell()
        taker = undefined
        send({ t: 'takesNotes', on: false })
      }
      return {
        selected(passage, at) {
          if (!mine()) return
          send({ t: 'selected', passage: passage && cut(passage), ...(passage && at ? { at: { left: at.left, top: at.top, bottom: at.bottom } } : {}) })
        },
        moved(list) {
          if (!mine()) return
          moved = list.map((n) => ('gone' in n ? { id: n.id, gone: true } : { id: n.id, ...cut(n) }))
          timer ??= setTimeout(tell, TELL_AFTER)
        },
        pressed(id) {
          if (mine()) send({ t: 'pressed', id })
        },
        dispose,
        [Symbol.dispose]: dispose,
      }
    },
    notes(list) {
      // Of an older list: what it says of the notes is told before the new one is shown.
      tell()
      notes = list
      taker?.show(list)
    },
    reveal: (id) => taker?.reveal(id),
    tell,
  }
}
