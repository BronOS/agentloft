// What only a browser knows of a mail that is drawn: how large its boxes came out, and how far apart its words are. The cleaner
// (backend/sanitize.js) bounds what a mail asks for, and an agent gets the words of its tree. So a word that lies beside its
// own ground, or a long way below the others with nothing to say so, would be the agent's and not the person's.

/** Less than a window is high: so much without a word is said to go on. */
const FAR = 800
/** So much wider than the page a table may be when there are pictures in it, which may be all there is for a long way to the right. */
const WIDE = 900

const words = (body) => document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
/** Where the letters of a text are, without the blanks around them. */
function lettersOf(text, range) {
  const { data } = text
  const from = data.search(/\S/)
  if (from < 0) return null
  range.setStart(text, from)
  range.setEnd(text, data.trimEnd().length)
  return range
}
const isIn = (r, box) => r.left >= box.left - 1.5 && r.right <= box.right + 1.5 && r.top >= box.top - 1.5 && r.bottom <= box.bottom + 1.5

/**
 * The tables with a cell that does not hold what is in it: its words, and the tables in it. Safari makes some, of cells over several
 * columns or rows, and what sticks out lies on the next cell's ground. And those with too many pictures beside each other.
 */
function broken(body) {
  const bad = new Set()
  const range = document.createRange()
  /** By element: the cell it is in, and by cell its box. */
  const cells = new Map()
  const boxes = new Map()
  const cellOf = (el) => {
    if (cells.has(el)) return cells.get(el)
    const way = []
    let cell = null
    for (let at = el; at && at !== body; at = at.parentElement) {
      if (cells.has(at)) {
        cell = cells.get(at)
        break
      }
      way.push(at)
      if (at.tagName === 'TD' || at.tagName === 'TH') {
        cell = at
        break
      }
    }
    for (const at of way) cells.set(at, cell)
    return cell
  }
  const boxOf = (cell) => boxes.get(cell) ?? boxes.set(cell, cell.getBoundingClientRect()).get(cell)
  const walk = words(body)
  for (let text = walk.nextNode(); text; text = walk.nextNode()) {
    const cell = cellOf(text.parentElement)
    if (!cell || bad.has(cell.closest('table')) || !lettersOf(text, range)) continue
    if (isIn(range.getBoundingClientRect(), boxOf(cell))) continue
    // A blank at the end of a line may hang out of its box, and is in that. A word may not.
    for (const m of text.data.matchAll(/\S+/g)) {
      range.setStart(text, m.index)
      range.setEnd(text, m.index + m[0].length)
      const r = range.getBoundingClientRect()
      if (!r.width || isIn(r, boxOf(cell))) continue
      bad.add(cell.closest('table'))
      break
    }
  }
  for (const table of body.querySelectorAll('table')) {
    const cell = cellOf(table.parentElement)
    const box = table.getBoundingClientRect()
    if (cell && !isIn(box, boxOf(cell))) bad.add(cell.closest('table'))
    if (box.width > body.clientWidth + WIDE && table.querySelector('.pic, img')) bad.add(table)
  }
  return bad
}

/** A table that does not hold its words becomes what no browser gets wrong: its cells one below the other. */
function flatten(body) {
  for (let round = 0; ; round++) {
    const bad = [...broken(body)].filter((t) => !t.classList.contains('flat'))
    if (!bad.length) return
    for (const table of round < 5 ? bad : body.querySelectorAll('table')) {
      table.classList.add('flat')
      // Beside the others these took no height.
      for (const row of table.rows) for (const cell of row.cells) cell.classList.toggle('empty', !/\S/.test(cell.textContent) && !cell.querySelector('img, .pic'))
    }
  }
}

/** Says where there is a long way to the next words, for each window's height of it: pictures may be blank, or not there yet. */
function mark(body) {
  const frame = body.parentElement
  const { top } = frame.getBoundingClientRect()
  const range = document.createRange()
  const lines = []
  const walk = words(body)
  for (let text = walk.nextNode(); text; text = walk.nextNode()) {
    if (!lettersOf(text, range)) continue
    // Line by line: a high picture may stand in one of them.
    for (const r of range.getClientRects()) if (r.width) lines.push([r.top - top, r.bottom - top, text.parentElement])
  }
  lines.sort((a, b) => a[0] - b[0])
  const marks = []
  let end = 0
  for (const [from, to, next] of lines) {
    if (from - end > FAR) {
      for (let y = end + FAR / 2; y < from - 100; y += FAR) {
        const at = Object.assign(document.createElement('button'), { type: 'button', className: 'on', textContent: 'The mail goes on below', tabIndex: -1 })
        at.style.top = `${Math.round(y)}px`
        at.addEventListener('click', () => next.scrollIntoView({ block: 'center' }))
        marks.push(at)
      }
    }
    end = Math.max(end, to)
  }
  const old = frame.querySelectorAll('.on')
  if (old.length === marks.length && marks.every((m, i) => m.style.top === old[i].style.top)) return
  for (const m of old) m.remove()
  frame.append(...marks)
}

const widths = new WeakMap()

/** Looks at a mail that is drawn, and again when its size is another. */
export function fit(body) {
  const { width } = body.getBoundingClientRect()
  if (!width) return
  // Not for a scroll bar that comes or goes, which this may be the cause of.
  if (!(Math.abs(widths.get(body) - width) < 20)) {
    widths.set(body, width)
    for (const table of body.querySelectorAll('.flat')) table.classList.remove('flat')
  }
  flatten(body)
  mark(body)
}
