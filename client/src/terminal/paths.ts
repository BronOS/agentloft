// What may be a file's path in a terminal's text: `src/a.ts:12:5`, `Update(docs/my notes.md)`, a path over two rows. Only
// words are found here. The daemon says which of them are files, and only those become links (`links.ts`). A program may
// print anything, so nothing here is trusted: a word is bounded, and is never more than a question.

/** A row of the terminal as drawn: its text, and the first and last cell (from 0) of each UTF-16 unit of it. */
export interface Row {
  text: string
  from: readonly number[]
  to: readonly number[]
  /** It goes on from the row above: the terminal wrapped it. */
  wrapped: boolean
}

/** Cells of the screen, from `[row, column]` to the last one, both within. */
export interface Span {
  start: readonly [row: number, column: number]
  end: readonly [row: number, column: number]
}

/** A word that may name a file. */
export interface Candidate {
  path: string
  line?: number
  span: Span
}

/** The longest path looked for, and the most words of one row. */
const PATH_MAX = 1024
export const WORDS_MAX = 64
/** How many rows a program that breaks its lines itself may lay one path over. */
const PIECES = 4

interface Word {
  path: string
  line?: number
  /** Where it is in its text. */
  start: number
  end: number
}

const NAMES = new Set(['Makefile', 'Dockerfile', 'Containerfile', 'Justfile', 'Gemfile', 'Rakefile', 'Procfile', 'Vagrantfile', 'LICENSE', 'README', 'CHANGELOG', 'CODEOWNERS'])

/** Whether a word looks like a path at all. Most of a text does not, and is never asked about. */
function likely(s: string): boolean {
  if (s.length < 2 || s.length > PATH_MAX || s.includes('://')) return false
  // oxlint-disable-next-line no-control-regex -- what no path a person clicks has
  if (/[\x00-\x1f\x7f]/.test(s)) return false
  if (/[^/.~\s]\/|\/[^/\s]/.test(s)) return true
  return NAMES.has(s) || /\.(?=[\w-]*[A-Za-z])[\w-]{1,16}$/.test(s)
}

/** Where in the file, as programs write it behind a path: `:12`, `:12:5`, `:12-34`, `(12,5)`, `#L12`. */
const PLACES = [/^(.+?):(\d{1,7})(?::\d+)?(?:-\d+(?::\d+)?)?$/, /^(.+?)\((\d{1,7})(?:[,:]\s*\d+)?\)$/, /^(.+?)(?:#|:)L(\d{1,7})(?:-L?\d+)?$/]
/** The same with more behind it, as `grep -n` prints it: `src/a.ts:12:const x`. */
const GREP = /^([^:]+):(\d{1,7}):/

const OPENS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' }
const CLOSES: Record<string, string> = { '(': ')', '[': ']', '{': '}' }

/** `text` between `start` and `end` without the punctuation around it, which a sentence or a list has. A bracket that is
 * opened in the word is part of it (`[id].ts`, `a.ts(12)`). */
function trimmed(text: string, start: number, end: number): [number, number] {
  while (start < end && /["'`“”‘’«»<,;:!?|*]/.test(text[start]!)) start++
  // Counted once, then kept up as they come off: a program may print a screen full of brackets, and this runs as the
  // person types beside it.
  const left = new Map<string, number>()
  const many = (c: string) => left.get(c) ?? 0
  const more = (c: string, by: number) => void left.set(c, many(c) + by)
  for (let i = start; i < end; i++) if ('()[]{}<>'.includes(text[i]!)) more(text[i]!, 1)
  while (start < end) {
    const [first, last] = [text[start]!, text[end - 1]!]
    const [opens, closes] = [OPENS[last], CLOSES[first]]
    if (/["'`“”‘’«»,;:!?.|*…]/.test(last)) end--
    else if (opens && many(last) > many(opens)) {
      more(last, -1)
      end--
    } else if (closes && many(first) > many(closes)) {
      more(first, -1)
      start++
    } else if (closes === last) {
      more(first, -1)
      more(last, -1)
      start++
      end--
    } else break
  }
  return [start, end]
}

/** What the word between `start` and `end` may name, the likeliest first. */
function named(text: string, start: number, end: number, spoken: (s: string) => string = (s) => s): Word[] {
  // Before anything looks at it: what is longer is no path, and a program may print a screen full of brackets.
  if (end - start > PATH_MAX) return []
  ;[start, end] = trimmed(text, start, end)
  const s = text.slice(start, end)
  if (!s) return []
  const out: Word[] = []
  const add = (raw: string, line?: number, cut = 0, until = end) => {
    const path = spoken(raw)
    if (likely(path)) out.push({ path, ...(line ? { line } : {}), start: start + cut, end: until })
    // A diff's `a/` and `b/`, and an agent's `@`, are not the path's.
    const bare = /^(?:[ab]\/|@)(?=.)/.exec(path)
    if (bare && likely(path.slice(bare[0].length))) out.push({ path: path.slice(bare[0].length), ...(line ? { line } : {}), start: start + cut, end: until })
  }
  if (s.startsWith('file:///')) {
    try {
      add(decodeURIComponent(s.slice('file://'.length)))
    } catch {
      // Not an address after all.
    }
    return out
  }
  if (s.includes('://')) return []
  const place = PLACES.map((p) => p.exec(s)).find((m) => m !== null)
  if (place) add(place[1]!, Number(place[2]))
  else {
    add(s)
    const grep = GREP.exec(s)
    if (grep) add(grep[1]!, Number(grep[2]), 0, start + grep[0].length - 1)
  }
  return out
}

/** The words of one line of text, each more than once where it can be read in more than one way. */
export function words(text: string): Word[] {
  const out: Word[] = []
  // Python's own way to say a place.
  for (const m of text.matchAll(/File "([^"]+)", line (\d{1,7})/g)) {
    const start = m.index + 'File "'.length
    if (likely(m[1]!)) out.push({ path: m[1]!, line: Number(m[2]), start, end: start + m[1]!.length })
  }
  // With spaces in it: in quotes or brackets, or standing alone between wide gaps.
  for (const m of text.matchAll(/(["'`])((?:(?!\1).){0,512} (?:(?!\1).){0,512})\1/g)) out.push(...named(text, m.index + 1, m.index + m[0].length - 1))
  for (const m of text.matchAll(/\(([^()]{0,512} [^()]{0,512})\)/g)) out.push(...named(text, m.index + 1, m.index + m[0].length - 1))
  for (const m of text.matchAll(/(?<![^\s│┃║|])[^\s│┃║|]+(?: [^\s│┃║|]+)+/g)) if (m[0].split(' ').length <= 8 && !m[0].includes('://')) out.push(...named(text, m.index, m.index + m[0].length))
  for (const m of text.matchAll(/(?:\\.|[^\s\\│┃║])+/g)) {
    const [start, end] = [m.index, m.index + m[0].length]
    const plain = m[0].replace(/\\(.)/g, '$1')
    if (plain !== m[0]) out.push(...named(text, start, end, (s) => s.replace(/\\(.)/g, '$1')))
    out.push(...named(text, start, end))
    if (m[0].includes('://')) continue
    // Glued to something else: `Update(src/a.ts)`, `--file=src/a.ts`, `error:src/a.ts`.
    for (const part of [/[^"'`()<>=,;]+/g, /[^"'`()[\]{}<>=,;:]+/g])
      for (const p of m[0].matchAll(part)) if (p[0].length < m[0].length) out.push(...named(text, start + p.index, start + p.index + p[0].length))
  }
  return out
}

/** Some rows' text as one, and where each unit of it is on the screen. */
interface Text {
  text: string
  cells: { row: number; from: number; to: number }[]
}

function textOf(rows: readonly Row[], pieces: readonly { row: number; start: number; end: number }[]): Text {
  const out: Text = { text: '', cells: [] }
  for (const { row, start, end } of pieces) {
    const r = rows[row]!
    out.text += r.text.slice(start, end)
    for (let i = start; i < end; i++) out.cells.push({ row, from: r.from[i]!, to: r.to[i]! })
  }
  return out
}

/** What a program draws around its text. */
const FRAME = /[\s│┃║|╎┆▏▕]/

/** The content of a row a program laid out itself, and the unbroken ends of it. */
function content(row: Row): { start: number; end: number; head: number; tail: number } | null {
  let [start, end] = [0, row.text.length]
  while (start < end && FRAME.test(row.text[start]!)) start++
  while (end > start && FRAME.test(row.text[end - 1]!)) end--
  if (start === end) return null
  let [head, tail] = [start, end]
  while (head < end && !/\s/.test(row.text[head]!)) head++
  while (tail > start && !/\s/.test(row.text[tail - 1]!)) tail--
  return { start, end, head, tail }
}

/** What in the row `at` may name a file, the likeliest first; they may overlap. Each span has a cell in that row. */
export function candidates(rows: readonly Row[], at: number): Candidate[] {
  if (!rows[at]) return []
  const out: (Candidate & { size: number })[] = []
  const take = (t: Text, only: number | null) => {
    for (const w of words(t.text)) {
      const cells = t.cells.slice(w.start, w.end)
      // A path in pieces is a link in the row that is pointed at: what a program drew between them is no part of it.
      const shown = only === null ? cells : cells.filter((c) => c.row === only)
      const [a, b] = [shown[0], shown.at(-1)]
      if (!a || !b || a.row > at || b.row < at) continue
      const { path, line } = w
      out.push({ path, ...(line ? { line } : {}), span: { start: [a.row, a.from], end: [b.row, b.to] }, size: cells.length })
    }
  }
  let first = at
  while (first > 0 && rows[first]!.wrapped) first--
  let last = at
  while (rows[last + 1]?.wrapped) last++
  const whole = (row: number) => ({ row, start: 0, end: rows[row]!.text.length })
  take(textOf(rows, Array.from({ length: last - first + 1 }, (_, i) => whole(first + i))), null)
  // Broken by the program itself, as an agent's own page does: the end of one row and the start of the next.
  for (let a = Math.max(0, at - PIECES + 1); a <= at; a++) {
    const from = content(rows[a]!)
    if (!from) continue
    const pieces = [{ row: a, start: from.tail, end: from.end }]
    for (let b = a + 1; b < Math.min(rows.length, a + PIECES); b++) {
      const next = content(rows[b]!)
      if (!next || rows[b]!.wrapped) break
      const piece = { row: b, start: next.start, end: next.head }
      if (b >= at) take(textOf(rows, [...pieces, piece]), at)
      // Only a row that is one piece from end to end has the path go on beneath it.
      if (next.head !== next.end) break
      pieces.push(piece)
    }
  }
  out.sort((x, y) => y.size - x.size)
  const seen = new Set<string>()
  const each = out.filter((c) => {
    const key = JSON.stringify([c.path, c.line, c.span])
    return !seen.has(key) && seen.add(key)
  })
  return each.map(({ path, line, span }) => ({ path, ...(line ? { line } : {}), span }))
}

const before = (a: readonly [number, number], b: readonly [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const apart = (a: Span, b: Span) => before(a.end, b.start) || before(b.end, a.start)

/** Of those that are files, the ones to show: the likeliest at each place. */
export function chosen<T extends { span: Span }>(found: readonly T[]): T[] {
  const out: T[] = []
  for (const c of found) if (out.every((o) => apart(o.span, c.span))) out.push(c)
  return out
}
