// The files a terminal's text names, as links (design 020, "Where a file opens from"). Nothing is looked for in what a
// program prints: only the row under the person's pointer is read, and only what looks like a path in it is asked of the
// daemon, so a flood costs nothing here. A click opens the file; where the program takes the mouse itself, a click is the
// program's, and ⌘ (Ctrl elsewhere) makes it the person's.

import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'
import { candidates, chosen, WORDS_MAX, type Candidate, type Row } from './paths.ts'

export interface Paths {
  /** Which of these words are files, as `files.open` takes them; null for each that is none. */
  look(words: string[]): Promise<readonly (string | null)[]>
  open(path: string, line?: number): void
}

/** The pointer rests this long on a row before anything is asked: one that only passes asks nothing. */
export const REST_MS = 60
/** An answer stands this long: the text is drawn again and again under a pointer that rests, and files come and go. */
const KNOWN_MS = 2000
/** How many rows of a wrapped line are read above and below the pointer. */
const AROUND = 24

function rowOf(line: IBufferLine, cols: number): Row {
  let text = ''
  const from: number[] = []
  const to: number[] = []
  const width = Math.min(cols, line.length)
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
    rows.push(rowOf(line, term.cols))
  }
  return { rows, first }
}

const keep = (e: MouseEvent) => {
  e.stopPropagation()
  e.preventDefault()
}

const sameWord = (a: Candidate, b: Candidate) => a.path === b.path && a.line === b.line && JSON.stringify(a.span) === JSON.stringify(b.span)

interface Openable {
  open(): void
}

/** Shows the links in `term`, drawn in `host`; what it answers takes them away. */
export function linkPaths(term: Terminal, host: HTMLElement, paths: Paths, mac: boolean): { dispose(): void } {
  const known = new Map<string, { file: string | null; until: number }>()
  let asked = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The link under the pointer. */
  let over: Openable | null = null
  let pressed: Openable | null = null

  const taken = () => term.modes.mouseTrackingMode !== 'none'
  const withKey = (e: MouseEvent) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
  /** The person's own press on a link, not a selection's and not the program's. */
  const means = (e: MouseEvent) => e.button === 0 && !e.shiftKey && !e.altKey && (withKey(e) || !(taken() || e.metaKey || e.ctrlKey))

  const find = async (all: readonly Candidate[]): Promise<Map<string, string>> => {
    const now = performance.now()
    for (const [w, k] of known) if (k.until < now) known.delete(w)
    const words = [...new Set(all.map((c) => c.path))].slice(0, WORDS_MAX)
    const ask = words.filter((w) => !known.has(w))
    if (ask.length) {
      const files = await paths.look(ask)
      const until = performance.now() + KNOWN_MS
      ask.forEach((w, i) => known.set(w, { file: files[i] ?? null, until }))
    }
    return new Map(words.flatMap((w) => (known.get(w)?.file ? [[w, known.get(w)!.file!] as const] : [])))
  }

  const linkOf = (c: Candidate, file: string, y: number, first: number): ILink => {
    const at = file + (c.line ? `:${c.line}` : '')
    const it: Openable = {
      open: () => {
        // A program may have written something else there since: what the person sees now is what they mean.
        const now = around(term, y)
        if (now.first === first && candidates(now.rows, y - first).some((n) => sameWord(n, c))) paths.open(file, c.line)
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
      const y = row - 1
      const { rows, first } = around(term, y)
      const all = candidates(rows, y - first)
      if (!all.length) return answer(undefined)
      const give = (files: Map<string, string>) => {
        // The pointer went on: its answer is another's now.
        if (mine !== asked) return
        const found = chosen(all.filter((c) => files.has(c.path)))
        answer(found.length ? found.map((c) => linkOf(c, files.get(c.path)!, y, first)) : undefined)
      }
      const now = performance.now()
      const wait = all.every((c) => (known.get(c.path)?.until ?? 0) > now) ? 0 : REST_MS
      timer = setTimeout(() => {
        // Refused (too many asked, the terminal closed) or no connection: no links.
        find(all).then(give, () => give(new Map()))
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
