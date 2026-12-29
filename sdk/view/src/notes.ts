// The person's notes in a page of plain HTML (`takeTextNotes`): what is selected, for core's own button and field, their
// marks over the text, and a number beside each. Nothing of the page's own elements is wrapped or changed: the marks are
// CSS highlights, and the numbers stand in one element of their own at the end of the text's.
//
// A note's place is counted over all text there is under the element, in sight or not, so it holds while a part folds
// away. Its quote is the text as it is read: spaces as they are drawn, a line end between two blocks.

import { MAX_QUOTE } from './taker.ts'
import type { NoteReports, PageBox, Registration, TextNote, TextPassage, View } from './types.ts'

/** How long a note the person asked to see stands out, in milliseconds. */
const FLASH = 900
const NAMES = { note: 'al-note', writing: 'al-note-writing', flash: 'al-note-flash' } as const
const NUMBERS = 'al-note-numbers'
/** What is in the page's HTML and is no text of it. */
const NO_TEXT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'TEXTAREA', 'SELECT', 'IFRAME', 'OBJECT', 'SVG', 'MATH'])

// ---- the text ----------------------------------------------------------------------------------------------------------

/** One text node, as it is read. */
export interface Piece {
  readonly text: string
  /** How many characters of all pieces are before it. */
  readonly base: number
  /** In sight: not in a part that is folded or hidden. */
  readonly shown: boolean
  /** A new line begins before it. */
  readonly newLine: boolean
  /** Which spaces are drawn as they are: all, line ends alone, or none. */
  readonly keeps: 'all' | 'lines' | 'none'
}

/** The text as it is read. `raw`: for each character of it, how many of all pieces' are before that one. */
export interface Plain {
  readonly text: string
  readonly raw: readonly number[]
}

export function readText(pieces: readonly Piece[], all = false): Plain {
  const out: string[] = []
  const raw: number[] = []
  const put = (c: string, at: number) => {
    out.push(c)
    raw.push(at)
  }
  /** A line has no spaces at its end. */
  const lineEnd = (at: number) => {
    while (out.at(-1) === ' ') {
      out.pop()
      raw.pop()
    }
    put('\n', at)
  }
  for (const p of pieces) {
    if (!p.shown && !all) continue
    if (p.newLine && out.length > 0 && out.at(-1) !== '\n') lineEnd(p.base)
    for (let i = 0; i < p.text.length; i++) {
      const c = p.text[i]!
      const at = p.base + i
      if (p.keeps === 'all' || !/[ \t\n\r\f]/.test(c)) put(c, at)
      else if (c === '\n' && p.keeps === 'lines') lineEnd(at)
      else if (out.length > 0 && !/[ \n]/.test(out.at(-1)!)) put(' ', at)
    }
  }
  return { text: out.join(''), raw }
}

/** The first index whose value is `at` or more. */
function from(raw: readonly number[], at: number): number {
  let a = 0
  let b = raw.length
  while (a < b) {
    const m = (a + b) >> 1
    if (raw[m]! < at) a = m + 1
    else b = m
  }
  return a
}

/** The passage between two places, without the spaces around it; null when that is all there is. */
export function passage(t: Plain, start: number, end: number): TextPassage | null {
  let a = from(t.raw, start)
  let b = from(t.raw, end)
  while (a < b && /\s/.test(t.text[a]!)) a++
  while (b > a && /\s/.test(t.text[b - 1]!)) b--
  if (a >= b) return null
  return { start: t.raw[a]!, end: t.raw[b - 1]! + 1, quote: beginning(t.text.slice(a, b)) }
}

/** As much as the window takes, and never half a character. */
function beginning(s: string): string {
  if (s.length <= MAX_QUOTE) return s
  const cut = s.slice(0, MAX_QUOTE)
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** Where a note's words are in this text: at its place, else the same words nearest to it; null when they are not in it. */
export function anchor(t: Plain, n: TextPassage): TextPassage | null {
  const { quote } = n
  if (quote === '') return null
  const near = from(t.raw, n.start)
  let at = near
  if (!t.text.startsWith(quote, near)) {
    const before = t.text.lastIndexOf(quote, near)
    const after = t.text.indexOf(quote, near)
    if (before < 0 && after < 0) return null
    at = before < 0 || (after >= 0 && after - near < near - before) ? after : before
  }
  const start = t.raw[at]!
  const said = t.raw[at + quote.length - 1]! + 1
  // Of a long passage only the beginning is known: it is as long as it was.
  const end = quote.length < MAX_QUOTE - 1 ? said : Math.min(Math.max(said, start + n.end - n.start), t.raw.at(-1)! + 1)
  return { start, end, quote }
}

// ---- the page ----------------------------------------------------------------------------------------------------------

interface Placed extends Piece {
  readonly node: Text
}

function pieces(root: Element): Placed[] {
  const out: Placed[] = []
  let base = 0
  let newLine = false
  const walk = (el: Element, above: boolean) => {
    if (NO_TEXT.has(el.tagName.toUpperCase()) || el.classList.contains(NUMBERS)) return
    if (el.tagName === 'BR') return void (newLine = true)
    const style = getComputedStyle(el)
    const shown = above && style.display !== 'none' && (el.checkVisibility?.() ?? true)
    const line = !style.display.startsWith('inline') && style.display !== 'contents'
    const space = style.whiteSpace
    const keeps = space === 'pre-line' ? 'lines' : space.startsWith('pre') || space === 'break-spaces' ? 'all' : 'none'
    newLine ||= line
    for (const c of el.childNodes) {
      if (c instanceof Element) walk(c, shown)
      else if (c instanceof Text) {
        const text = c.data
        out.push({ node: c, text, base, shown, newLine, keeps })
        base += text.length
        if (/\S/.test(text)) newLine = false
      }
    }
    newLine ||= line
  }
  walk(root, true)
  return out
}

/** Takes the notes on the text under `root`, until it is disposed. */
export function textNotes(view: Pick<View, 'takeNotes' | 'ready' | 'theme' | 'onTheme'>, root: Element): Registration {
  let notes: readonly TextNote[] | null = null
  /** Where each note is now. */
  const places = new Map<number, TextPassage>()
  const drawn = new Map<number, Range>()
  let nodes: Placed[] = []
  /** For each, how many characters there are up to its end. */
  let ends: number[] = []
  let shown: Plain = { text: '', raw: [] }
  let flashing: number | null = null
  let flashEnds: ReturnType<typeof setTimeout> | undefined
  let dragging = false
  let told = 'null'
  let toldPlaces = ''
  let frame = 0
  /** What the next frame does: reads the text anew, or only looks where things are. */
  let stale = false
  let reports: NoteReports<TextPassage> | null = null
  const life = new AbortController()
  const sheet = new CSSStyleSheet()
  const numbers = document.createElement('div')
  numbers.className = NUMBERS
  // Beside the text for the eye: core's list has them for everybody.
  numbers.setAttribute('aria-hidden', 'true')

  const rangeOf = (p: TextPassage): Range | null => {
    const at = (place: number) => nodes[from(ends, place + 1)]
    const a = at(p.start)
    const b = at(p.end - 1)
    if (!a || !b) return null
    const range = document.createRange()
    range.setStart(a.node, Math.min(p.start - a.base, a.node.length))
    range.setEnd(b.node, Math.min(p.end - b.base, b.node.length))
    return range
  }

  /** How many characters are before a place in the page. */
  const placeOf = (container: Node, offset: number): number => {
    const own = nodes.find((n) => n.node === container)
    if (own) return own.base + offset
    const point = document.createRange()
    point.setStart(container, offset)
    const next = nodes.find((n) => point.comparePoint(n.node, 0) >= 0)
    return next ? next.base : (ends.at(-1) ?? 0)
  }

  const boxOf = (range: Range): PageBox => {
    const rects = range.getClientRects()
    const first = rects[0] ?? range.getBoundingClientRect()
    const all = range.getBoundingClientRect()
    return { left: Math.round(first.left), top: Math.round(all.top), bottom: Math.round(all.bottom) }
  }

  const read = () => {
    nodes = pieces(root)
    ends = nodes.map((n) => n.base + n.text.length)
    shown = readText(nodes)
    drawn.clear()
    let every: Plain | null = null
    const now: Parameters<NoteReports<TextPassage>['moved']>[0][number][] = []
    for (const n of notes ?? []) {
      const was = (n.number === 0 ? undefined : places.get(n.id)) ?? n
      const seen = anchor(shown, was)
      // Folded away, it is still there.
      const at = seen ?? anchor((every ??= readText(nodes, true)), was)
      if (at) places.set(n.id, at)
      const range = seen && rangeOf(seen)
      if (range) drawn.set(n.id, range)
      if (n.number !== 0) now.push(at ? { id: n.id, ...at } : { id: n.id, gone: true })
    }
    const text = JSON.stringify(now)
    if (text !== toldPlaces) {
      toldPlaces = text
      reports?.moved(now)
    }
    mark()
  }

  const mark = () => {
    const of = (want: (n: TextNote) => boolean) => (notes ?? []).filter(want).flatMap((n) => drawn.get(n.id) ?? [])
    const groups = {
      note: of((n) => n.number !== 0 && n.id !== flashing),
      writing: of((n) => n.number === 0),
      flash: of((n) => n.number !== 0 && n.id === flashing),
    }
    const list = (notes ?? []).filter((n) => n.number !== 0 && drawn.has(n.id))
    const buttons: HTMLElement[] = list.map((n) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.tabIndex = -1
      b.textContent = String(n.number)
      b.title = `Note ${n.number}`
      b.dataset['note'] = String(n.id)
      b.addEventListener('mousedown', (e) => e.preventDefault())
      b.addEventListener('click', () => reports?.pressed(n.id))
      return b
    })
    // A browser without highlights gets lines drawn under the same text.
    const lines: HTMLElement[] = []
    for (const [kind, ranges] of Object.entries(groups) as [keyof typeof NAMES, Range[]][]) {
      if (typeof Highlight === 'function' && CSS.highlights) CSS.highlights.set(NAMES[kind], new Highlight(...ranges))
      else for (const r of ranges) for (const box of r.getClientRects()) lines.push(line(kind, box))
    }
    numbers.replaceChildren(...lines, ...buttons)
    if (notes === null) numbers.remove()
    else if (numbers.parentElement !== root) {
      // What the numbers are placed by, and scroll along with.
      if (getComputedStyle(root).position === 'static') (root as HTMLElement).style.position = 'relative'
      root.append(numbers)
    }
    place()
  }

  const line = (kind: string, box: DOMRect) => {
    const el = document.createElement('i')
    el.dataset['kind'] = kind
    el.dataset['box'] = JSON.stringify([box.left, box.top, box.width, box.height])
    return el
  }

  /** The numbers beside their texts, one under another where two begin on one line. */
  const place = () => {
    if (!numbers.isConnected) return
    const zero = numbers.getBoundingClientRect()
    const text = root.getBoundingClientRect().left + root.clientLeft + (parseFloat(getComputedStyle(root).paddingLeft) || 0)
    let last = -Infinity
    const at = [...numbers.querySelectorAll('button')].map((b) => ({ b, top: drawn.get(Number(b.dataset['note']))?.getClientRects()[0]?.top }))
    for (const { b, top } of at.toSorted((x, y) => (x.top ?? 0) - (y.top ?? 0))) {
      b.hidden = top === undefined
      if (top === undefined) continue
      last = Math.max(top + 2, last + 19)
      const left = Math.max(root.getBoundingClientRect().left + root.clientLeft + 2, text - 30)
      b.style.translate = `${left - zero.left}px ${last - zero.top}px`
    }
    for (const el of numbers.querySelectorAll('i')) {
      const box = el.dataset['box']
      if (box === undefined) continue
      const [left, top, width, height] = JSON.parse(box) as [number, number, number, number]
      Object.assign(el.style, { translate: `${left - zero.left}px ${top - zero.top}px`, width: `${width}px`, height: `${height}px` })
      delete el.dataset['box']
    }
  }

  const look = () => {
    if (notes === null) return
    let got: { passage: TextPassage; box: PageBox } | null = null
    const writing = notes.find((n) => n.number === 0)
    if (writing) {
      const range = drawn.get(writing.id)
      const at = places.get(writing.id)
      if (range && at) got = { passage: at, box: boxOf(range) }
    } else {
      const s = document.getSelection()
      if (!dragging && s !== null && s.rangeCount > 0 && !s.isCollapsed) {
        const r = s.getRangeAt(0)
        const p = r.intersectsNode(root) ? passage(shown, placeOf(r.startContainer, r.startOffset), placeOf(r.endContainer, r.endOffset)) : null
        const range = p && rangeOf(p)
        if (range) got = { passage: p, box: boxOf(range) }
      }
    }
    const text = JSON.stringify(got)
    if (text === told) return
    told = text
    reports?.selected(got?.passage ?? null, got?.box)
  }

  const soon = (anew = false) => {
    stale ||= anew
    if (frame !== 0 || notes === null) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (notes === null) return
      if (stale) read()
      else place()
      stale = false
      look()
    })
  }

  const style = () => {
    // Highlights do not take the page's variables in every browser: these are the colours themselves.
    const { accent, 'accent-fg': on, focus } = view.theme.colors
    const under = (kind: string, rule: string) => `::highlight(${NAMES[kind as keyof typeof NAMES]}){${rule}}\n.${NUMBERS} i[data-kind=${kind}]{${rule.replace('text-decoration:underline', 'border-bottom:solid')}}`
    sheet.replaceSync(`
      ${under('note', `background-color:color-mix(in srgb,${accent} 26%,transparent);text-decoration:underline 2px ${accent}`)}
      ${under('writing', `background-color:color-mix(in srgb,${accent} 34%,transparent)`)}
      ${under('flash', `background-color:color-mix(in srgb,${accent} 55%,transparent);text-decoration:underline 2px ${focus}`)}
      .${NUMBERS}{position:absolute;top:0;left:0;width:0;height:0;margin:0;padding:0;user-select:none;-webkit-user-select:none}
      .${NUMBERS} i{position:absolute;top:0;left:0;box-sizing:border-box;pointer-events:none}
      .${NUMBERS} button{position:absolute;top:0;left:0;display:inline-grid;place-items:center;box-sizing:border-box;min-width:17px;height:17px;margin:0;padding:0 4px;border:0;border-radius:9px;font:700 10.5px/1 var(--al-font-ui,system-ui,sans-serif);color:${on};background:${accent};cursor:pointer}
      .${NUMBERS} button[hidden]{display:none}
      @media (forced-colors:active){.${NUMBERS} button{border:1px solid ButtonText}}
    `)
  }

  const { signal } = life
  const on = (target: EventTarget, type: string, run: (e: Event) => void, capture = false) => target.addEventListener(type, run, { signal, passive: true, capture })
  // What is selected is told once the button is let go: core's button would jump about under the pointer.
  on(document, 'pointerdown', (e) => (e as PointerEvent).button === 0 && (dragging = true), true)
  for (const type of ['pointerup', 'pointercancel', 'blur']) {
    on(window, type, () => {
      if (!dragging) return
      dragging = false
      soon()
    }, true)
  }
  on(document, 'selectionchange', () => soon())
  on(document, 'scroll', () => soon(), true)
  on(window, 'resize', () => soon())
  const sizes = new ResizeObserver(() => soon())
  sizes.observe(root)
  const changes = new MutationObserver((list) => {
    const own = (n: Node) => n === numbers || numbers.contains(n)
    if (list.some((m) => !own(m.target) && (m.type !== 'childList' || [...m.addedNodes, ...m.removedNodes].some((n) => n !== numbers)))) soon(true)
  })
  changes.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'open', 'class', 'style'] })

  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
  let themes: Registration | null = null
  void view.ready.then(() => {
    if (signal.aborted) return
    style()
    themes = view.onTheme(style)
  })

  reports = view.takeNotes({
    show(list) {
      const have = new Set(list?.map((n) => n.id))
      for (const id of places.keys()) if (!have.has(id) || id === 0) places.delete(id)
      // What was told of an earlier list is nobody's now.
      if (notes === null) told = 'null'
      // A note was written on what was selected: the selection has done its work.
      const added = notes?.some((n) => n.number === 0) && list?.some((n) => n.number !== 0 && !notes?.some((x) => x.id === n.id))
      notes = list
      if (added) document.getSelection()?.removeAllRanges()
      if (list === null) {
        cancelAnimationFrame(frame)
        frame = 0
        drawn.clear()
        mark()
        return
      }
      // The window may answer at once: it is told in a frame, not while it speaks.
      soon(true)
    },
    reveal(id) {
      const at = places.get(id)
      const node = at && rangeOf(at)?.startContainer.parentElement
      if (!node) return
      for (let d = node.closest('details:not([open])'); d; d = node.closest('details:not([open])')) (d as HTMLDetailsElement).open = true
      node.scrollIntoView({ block: 'center' })
      clearTimeout(flashEnds)
      flashing = id
      soon(true)
      flashEnds = setTimeout(() => {
        flashing = null
        if (notes !== null) mark()
      }, FLASH)
    },
  })

  const dispose = () => {
    if (signal.aborted) return
    life.abort()
    cancelAnimationFrame(frame)
    clearTimeout(flashEnds)
    sizes.disconnect()
    changes.disconnect()
    themes?.dispose()
    reports?.dispose()
    notes = null
    drawn.clear()
    mark()
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
  }
  return { dispose, [Symbol.dispose]: dispose }
}
