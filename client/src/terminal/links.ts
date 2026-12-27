// The files a terminal's text names, as links (design 020, "Where a file opens from"). Nothing is looked for in what a
// program prints: only the row under the person's pointer is read, and only what looks like a path in it is asked of the
// daemon, so a flood costs nothing here. A click opens the file; where the program takes the mouse itself, a click is the
// program's, and ⌘ (Ctrl elsewhere) makes it the person's.

import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'
import { candidates, chosen, WORDS_MAX, type Candidate, type Row } from './paths.ts'
import { sameRun, type Target } from './visible.ts'

export interface Paths {
  /** Whose text is drawn; null while there is none, or it is about to change. One view shows many terminals in turn, and
   * a word means another file in each. */
  drawn(): Target | null
  /** Which of these words are files in that terminal, as `files.open` takes them; null for each that is none. */
  look(terminal: number, words: string[]): Promise<readonly (string | null)[]>
  open(path: string, line?: number): void
  /** What `look` asks: all its views together ask it one question at a time. */
  asks: object
}

/** The pointer rests this long on a row before anything is asked: one that only passes asks nothing. */
export const REST_MS = 60
/** An answer stands this long: the text is drawn again and again under a pointer that rests, and files come and go. */
const KNOWN_MS = 2000
/** How many rows of a wrapped line are read above and below the pointer. */
const AROUND = 24

/** `next`: the row beneath. */
function rowOf(line: IBufferLine, cols: number, next: IBufferLine | undefined): Row {
  let text = ''
  const from: number[] = []
  const to: number[] = []
  let width = Math.min(cols, line.length)
  // A wide character that did not fit went on to the next row, and left its cell here empty: that is no space in a path.
  if (next?.isWrapped && next.getCell(0)?.getWidth() === 2 && line.getCell(width - 1)?.getChars() === '') width--
  for (let x = 0; x < width; x++) {
    const cell = line.getCell(x)
    if (!cell) break
    // The second half of a wide character.
    if (cell.getWidth() === 0) continue
    const chars = cell.getChars() || ' '
    text += chars
    for (let i = 0; i < chars.length; i++) {
      from.push(x)
      to.push(x + cell.getWidth() - 1)
    }
  }
  return { text, from, to, wrapped: line.isWrapped }
}

/** The rows around row `y` (from 0) of the buffer, and which of them it is. */
function around(term: Terminal, y: number): { rows: Row[]; first: number } {
  const b = term.buffer.active
  const first = Math.max(0, y - AROUND)
  const rows: Row[] = []
  for (let i = first; i <= Math.min(b.length - 1, y + AROUND); i++) {
    const line = b.getLine(i)
    if (!line) break
    rows.push(rowOf(line, term.cols, b.getLine(i + 1)))
  }
  return { rows, first }
}

const keep = (e: MouseEvent) => {
  e.stopPropagation()
  e.preventDefault()
}

const sameWord = (a: Candidate, b: Candidate) => a.path === b.path && a.line === b.line && JSON.stringify(a.span) === JSON.stringify(b.span)

const gone = () => new Error('another terminal is shown')

interface Openable {
  open(): void
}

/** One question at a time: a disk that does not answer (a network volume that sleeps) holds one, not one for each row the
 * pointer went over. The latest waits for its turn; the one it takes the place of is refused. */
class Turns {
  #busy = false
  #next: { run: () => void; drop: () => void } | null = null

  take<T>(ask: () => Promise<T>): Promise<T> {
    return new Promise<T>((ok, no) => {
      const run = () => {
        this.#busy = true
        const done = () => {
          this.#busy = false
          const next = this.#next
          this.#next = null
          next?.run()
        }
        ask().then(ok, no).finally(done)
      }
      this.#next?.drop()
      this.#next = null
      if (this.#busy) this.#next = { run, drop: () => no(new Error('the pointer went on')) }
      else run()
    })
  }
}
const turns = new WeakMap<object, Turns>()

/** Shows the links in `term`, drawn in `host`; what it answers takes them away. */
export function linkPaths(term: Terminal, host: HTMLElement, paths: Paths, mac: boolean): { dispose(): void } {
  /** Of the terminal `knownOf`, and of that run of it. */
  const known = new Map<string, { file: string | null; until: number }>()
  let knownOf: Target | null = null
  let turn = turns.get(paths.asks)
  if (!turn) turns.set(paths.asks, (turn = new Turns()))
  const inTurn = turn
  let asked = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The link under the pointer. */
  let over: Openable | null = null
  let pressed: Openable | null = null

  const taken = () => term.modes.mouseTrackingMode !== 'none'
  const withKey = (e: MouseEvent) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
  /** The person's own press on a link, not a selection's and not the program's. */
  const means = (e: MouseEvent) => e.button === 0 && !e.shiftKey && !e.altKey && (withKey(e) || !(taken() || e.metaKey || e.ctrlKey))

  /** Drops what is known by now of another terminal's words, or for too long; whose text it is about. */
  const fresh = (): Target | null => {
    const at = paths.drawn()
    if (!sameRun(at, knownOf)) known.clear()
    knownOf = at
    const now = performance.now()
    for (const [w, k] of known) if (k.until < now) known.delete(w)
    return at
  }

  /** The files among the words of `at`'s text. */
  const find = async (at: Target, all: readonly Candidate[]): Promise<Map<string, string>> => {
    if (!sameRun(fresh(), at)) throw gone()
    const found = new Map<string, string>()
    const ask: string[] = []
    for (const w of [...new Set(all.map((c) => c.path))].slice(0, WORDS_MAX)) {
      const k = known.get(w)
      if (!k) ask.push(w)
      else if (k.file !== null) found.set(w, k.file)
    }
    if (!ask.length) return found
    const files = await inTurn.take(() => (sameRun(paths.drawn(), at) ? paths.look(at.terminal, ask) : Promise.reject(gone())))
    if (!sameRun(fresh(), at)) throw gone()
    const until = performance.now() + KNOWN_MS
    ask.forEach((w, i) => {
      const file = files[i] ?? null
      known.set(w, { file, until })
      if (file !== null) found.set(w, file)
    })
    return found
  }

  const linkOf = (whose: Target, c: Candidate, file: string, y: number, first: number): ILink => {
    const at = file + (c.line ? `:${c.line}` : '')
    /** A program may have written something else there since: what the person sees now is what they mean. */
    const there = () => {
      const now = around(term, y)
      return now.first === first && candidates(now.rows, y - first).some((n) => sameWord(n, c))
    }
    const it: Openable = {
      open: () => {
        const now = paths.drawn()
        if (!now || !there()) return
        if (sameRun(now, whose)) return paths.open(file, c.line)
        // xterm.js keeps a row's links while the pointer stays on the row, also when another terminal is shown there: the
        // word is that one's now, and is looked for anew.
        find(now, [c]).then(
          (files) => {
            const its = files.get(c.path)
            if (its && sameRun(paths.drawn(), now) && there()) paths.open(its, c.line)
          },
          () => {},
        )
      },
    }
    return {
      text: at,
      // Cells and rows from 1, the last one within.
      range: { start: { x: c.span.start[1] + 1, y: first + c.span.start[0] + 1 }, end: { x: c.span.end[1] + 1, y: first + c.span.end[0] + 1 } },
      decorations: { underline: true, pointerCursor: true },
      activate: (e) => {
        if (means(e) && !taken() && !term.hasSelection()) it.open()
      },
      hover: () => {
        over = it
        host.title = taken() ? `${mac ? '⌘-click' : 'Ctrl+click'} opens ${at}` : `Open ${at}`
      },
      leave: () => {
        if (over !== it) return
        over = null
        host.removeAttribute('title')
      },
    }
  }

  const provider = term.registerLinkProvider({
    provideLinks: (row, answer) => {
      const mine = ++asked
      clearTimeout(timer)
      const whose = fresh()
      if (!whose) return answer(undefined)
      const y = row - 1
      const { rows, first } = around(term, y)
      const all = candidates(rows, y - first)
      if (!all.length) return answer(undefined)
      const give = (files: Map<string, string>) => {
        // The pointer went on: its answer is another's now.
        if (mine !== asked) return
        if (!sameRun(paths.drawn(), whose)) return answer(undefined)
        const found = chosen(all.filter((c) => files.has(c.path)))
        answer(found.length ? found.map((c) => linkOf(whose, c, files.get(c.path)!, y, first)) : undefined)
      }
      const wait = all.every((c) => known.has(c.path)) ? 0 : REST_MS
      timer = setTimeout(() => {
        // Refused (too many asked, the terminal closed), or no connection: no links.
        find(whose, all).then(give, () => give(new Map()))
      }, wait)
    },
  })

  // Where the program takes the mouse, xterm.js reports every press to it, one with ⌘ too: a press on a link is kept from
  // it, and so is its end.
  const down = (e: MouseEvent) => {
    pressed = null
    if (!over || !taken() || !withKey(e) || !means(e)) return
    pressed = over
    keep(e)
  }
  const up = (e: MouseEvent) => {
    if (!pressed) return
    const it = pressed
    pressed = null
    keep(e)
    if (over === it && e.button === 0) it.open()
  }
  host.addEventListener('mousedown', down, true)
  host.addEventListener('mouseup', up, true)
  return {
    dispose: () => {
      asked++
      clearTimeout(timer)
      provider.dispose()
      host.removeEventListener('mousedown', down, true)
      host.removeEventListener('mouseup', up, true)
      host.removeAttribute('title')
    },
  }
}
