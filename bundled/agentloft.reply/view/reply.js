// The Latest reply page: asks its backend for the reply of the terminal its view was opened for, draws it, copies it.
// A newer reply is offered with a line, never drawn under the person's eyes. The person can note passages of the
// reply (or the whole of it); the backend keeps the notes, and Send gives them to an agent through core's picker.
import { view } from '/sdk/1/view.js'
import { draw, toMarkdown } from './draw.js'
import { counter, flatLength, NOTE_MAX, placeMarks, quoteOf } from './marks.js'
import { parse } from './markdown.js'
import { isNewer } from './newer.js'

const $ = (id) => document.getElementById(id)
const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const HINT = 'Select a passage to note it or send it.'
let shown = null
/** The notes on the shown reply, as the backend keeps them. @type {{ quote?: string, text: string, at: string }[]} */
let notes = []
let drawer = false

// ── Icons: the design system's strokes, drawn with elements. ──
const PATHS = {
  pen: 'M4 20l4-1 11-11-3-3L5 16zM14 6l3 3',
  send: 'M4 12l16-8-6 16-2-7z',
  note: 'M5 4h14v12l-4 4H5zM15 16v4M15 16h4',
  close: 'M6 6l12 12M18 6L6 18',
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'al-i')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', PATHS[name])
  svg.append(path)
  return svg
}
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  e.append(...kids)
  return e
}
$('sel-note').append(icon('pen'), 'Note')
$('sel-send').append(icon('send'), 'Send…')
$('drawer-close').append(icon('close'))

// ── The status line: what happened, for a while, then the hint again. ──
let saidTimer = 0
function say(words) {
  $('said').textContent = words
  clearTimeout(saidTimer)
  saidTimer = setTimeout(() => ($('said').textContent = shown ? HINT : ''), 6000)
}
const why = (e) => e?.message ?? String(e)

// ── The reply, with its notes marked. ──
function paint() {
  const out = $('reply')
  if (!shown) return
  out.replaceChildren(...draw(document, parse(shown.markdown)))
  const nodes = []
  const walk = document.createTreeWalker(out, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) nodes.push(n)
  const { found, byNode } = placeMarks(nodes.map((n) => n.data), notes.map((n) => n.quote), notes.map((n) => n.pos))
  for (const [k, segs] of byNode) {
    const node = nodes[k]
    const frag = document.createDocumentFragment()
    let at = 0
    for (const s of segs) {
      frag.append(node.data.slice(at, s.from))
      const number = String(s.note + 1)
      const mark = el('mark', { class: 'nt', 'data-note': String(s.note), title: `Note ${number}` }, node.data.slice(s.from, s.to))
      if (s.last) mark.append(el('sup', {}, number))
      frag.append(mark)
      at = s.to
    }
    frag.append(node.data.slice(at))
    node.replaceWith(frag)
  }
  return found
}

function render(r) {
  // Another reply's notes are never drawn on this one, even while its own are read.
  if (r.markdown === null || r.turnId !== shown?.turnId) notes = []
  shown = r.markdown === null ? null : r
  const out = $('reply')
  closeMenus()
  if (!shown) {
    out.replaceChildren(el('p', { class: 'empty' }, `${r.label ?? 'This agent'} has no reply to show yet.`))
    $('when').textContent = 'No reply yet'
    $('said').textContent = ''
  } else {
    $('when').textContent = `The reply of ${time(shown.at)}`
    $('said').textContent = HINT
  }
  $('copy').disabled = !shown
  $('notes-btn').disabled = !shown
  document.querySelector('.newer').hidden = true
  drawNotes()
}

/** The notes changed: the marks and the drawer follow. */
function setNotes(list) {
  notes = Array.isArray(list) ? list : []
  drawNotes()
}

function drawNotes() {
  const found = paint() ?? []
  const btn = $('notes-btn')
  btn.replaceChildren(icon('note'), notes.length ? `Notes ${notes.length}` : 'Notes')
  btn.setAttribute('aria-pressed', String(drawer))
  $('main').dataset.drawer = drawer ? 'open' : 'closed'
  const cards = $('cards')
  if (!notes.length) {
    cards.replaceChildren(
      el('p', { class: 'empty' }, 'No notes yet. Select a passage in the reply and pick Note, or write a note on the whole reply below.'),
    )
    return
  }
  cards.replaceChildren(
    ...notes.map((n, i) => {
      const number = String(i + 1)
      const remove = el('button', { type: 'button', class: 'al-ghost al-small al-icon', 'aria-label': `Remove note ${number}`, title: 'Remove' }, icon('close'))
      // The note as this page shows it, not its place: another window may have changed the list.
      const note = { at: n.at, text: n.text, ...(n.quote ? { quote: n.quote } : {}) }
      remove.addEventListener('click', () => void change({ notes: 'remove', note }, `Note ${number} removed`))
      let quote
      if (!n.quote) quote = el('p', { class: 'q whole' }, 'On the whole reply')
      else if (found[i]) {
        quote = el('button', { type: 'button', class: 'q', title: 'Show the passage' }, `“${n.quote}”`)
        quote.addEventListener('click', () => flashMark(i))
      } else quote = el('p', { class: 'q lost', title: 'Not marked: the passage overlaps another note’s, or is not in the reply as drawn' }, `“${n.quote}”`)
      return el(
        'div',
        { class: 'card', 'data-card': String(i) },
        el('div', { class: 'top' }, el('span', { class: 'n' }, number), el('span', { class: 'by' }, `You · ${time(n.at)}`), remove),
        quote,
        el('p', { class: 't' }, n.text),
      )
    }),
  )
}

function flashMark(i) {
  const marks = $('reply').querySelectorAll(`mark.nt[data-note="${i}"]`)
  if (!marks.length) return
  marks[0].scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' })
  for (const m of marks) m.classList.add('flash')
  setTimeout(() => marks.forEach((m) => m.classList.remove('flash')), 900)
}

function openDrawer(on) {
  drawer = on
  btnState()
}
function btnState() {
  $('notes-btn').setAttribute('aria-pressed', String(drawer))
  $('main').dataset.drawer = drawer ? 'open' : 'closed'
}

// A mark opens the drawer at its card.
$('reply').addEventListener('click', (e) => {
  const mark = e.target instanceof Element ? e.target.closest('mark.nt') : null
  if (!mark || !getSelection()?.isCollapsed) return
  openDrawer(true)
  const card = $('cards').querySelector(`[data-card="${mark.dataset.note}"]`)
  if (!card) return
  card.scrollIntoView({ block: 'nearest', behavior: reduced.matches ? 'auto' : 'smooth' })
  card.classList.add('flash')
  setTimeout(() => card.classList.remove('flash'), 900)
})
$('notes-btn').addEventListener('click', () => openDrawer(!drawer))
$('drawer-close').addEventListener('click', () => {
  openDrawer(false)
  $('notes-btn').focus()
})

/** Asks the backend to change the notes; its answer is the list now. */
async function change(message, done) {
  try {
    const answer = await view.request(message)
    setNotes(answer?.notes)
    if (done) say(done)
    return true
  } catch (e) {
    say(`Can’t keep the note: ${why(e)}`)
    return false
  }
}

// ── The selection menu, above a selection in the reply. Its buttons take no focus, so the selection stays. ──
const doc = $('doc')
const selmenu = $('selmenu')
const notebox = $('notebox')
/** The passage selected: its quote, where it starts in the reply, and where it is on screen. */
let sel = null

function place(box, rect, below) {
  const d = doc.getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.left - d.left + doc.scrollLeft, d.width - box.offsetWidth - 12))
  const top = below ? rect.bottom - d.top + doc.scrollTop + 8 : Math.max(doc.scrollTop + 4, rect.top - d.top + doc.scrollTop - box.offsetHeight - 8)
  box.style.left = `${left}px`
  box.style.top = `${top}px`
}

/**
 * The selected text of the reply and where it starts (as the marks count, over the text drawn: the marks' numbers left
 * out).
 */
function selectedQuote(range) {
  const root = $('reply')
  const parts = []
  let pos = 0
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (n.parentElement?.closest('mark.nt > sup')) continue
    if (!range.intersectsNode(n)) {
      if (!parts.length) pos += flatLength(n.data)
      continue
    }
    const end = n === range.endContainer ? range.endOffset : n.data.length
    const start = n === range.startContainer ? range.startOffset : 0
    if (!parts.length) pos += flatLength(n.data.slice(0, start))
    parts.push({ text: n.data.slice(start, end), block: n.parentElement?.closest('p, li, h2, h3, h4, h5, h6, pre, blockquote') })
  }
  return { quote: quoteOf(parts), pos }
}

function onSelect() {
  if (!notebox.hidden || !shown) return
  const s = getSelection()
  const reply = $('reply')
  if (!s || s.isCollapsed || s.rangeCount === 0 || !reply.contains(s.anchorNode) || !reply.contains(s.focusNode)) {
    selmenu.hidden = true
    return
  }
  const range = s.getRangeAt(0)
  const { quote, pos } = selectedQuote(range)
  if (!quote) {
    selmenu.hidden = true
    return
  }
  sel = { quote, pos, rect: range.getBoundingClientRect() }
  selmenu.hidden = false
  place(selmenu, sel.rect, false)
}
$('reply').addEventListener('pointerup', () => setTimeout(onSelect, 0))
$('reply').addEventListener('keyup', (e) => {
  if (e.shiftKey) onSelect()
})
document.addEventListener('selectionchange', () => {
  if (getSelection()?.isCollapsed && notebox.hidden) selmenu.hidden = true
})
selmenu.addEventListener('pointerdown', (e) => e.preventDefault())
selmenu.addEventListener('mousedown', (e) => e.preventDefault())

// ── The note box, under the passage: Note adds; Send… adds, then opens core's picker. ──
let thenSend = false
const nbText = $('nb-text')
const nbAdd = $('nb-add')
function openNoteBox(send) {
  if (!sel) return
  thenSend = send
  selmenu.hidden = true
  $('nb-quote').textContent = `“${sel.quote.length > 160 ? `${sel.quote.slice(0, 159)}…` : sel.quote}”`
  nbText.value = ''
  nbText.placeholder = send ? 'What should the agent do about this?' : 'Your note…'
  nbAdd.textContent = send ? 'Add and send…' : 'Add note'
  nbAdd.disabled = true
  counted(nbText, $('nb-keys'), 'Enter adds · Shift+Enter new line · Esc cancels')
  notebox.hidden = false
  place(notebox, sel.rect, true)
  // The person just pressed Note in this page: the keys are already here.
  nbText.focus()
}
function closeNoteBox() {
  // The keys go back to the reply, not to nowhere.
  if (notebox.contains(document.activeElement)) $('reply').focus({ preventScroll: true })
  notebox.hidden = true
  sel = null
}
function closeMenus() {
  closeNoteBox()
  selmenu.hidden = true
}
$('sel-note').addEventListener('click', () => openNoteBox(false))
$('sel-send').addEventListener('click', () => openNoteBox(true))
$('nb-cancel').addEventListener('click', () => closeNoteBox())

/** Near the cap, the line under a note counts its characters. */
function counted(ta, line, words) {
  const c = counter(ta.value.length)
  line.textContent = c || words
}
nbText.addEventListener('input', () => {
  nbAdd.disabled = !nbText.value.trim()
  counted(nbText, $('nb-keys'), 'Enter adds · Shift+Enter new line · Esc cancels')
})

let adding = false
async function commit() {
  const text = nbText.value.trim()
  if (!text || !sel || adding || text.length > NOTE_MAX) return
  adding = true
  nbAdd.disabled = true
  const send = thenSend
  const ok = await change({ notes: 'add', quote: sel.quote, pos: sel.pos, text }, send ? '' : 'Note added · it goes with Send')
  adding = false
  nbAdd.disabled = false
  if (!ok) return
  closeNoteBox()
  getSelection()?.removeAllRanges()
  if (send) sendNotes()
}
nbAdd.addEventListener('click', () => void commit())
/** Enter adds, Shift+Enter is a new line; Enter that confirms an input method's text is the method's. */
function enterAdds(ta, add) {
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    e.preventDefault()
    if (e.isComposing || e.keyCode === 229) return
    add()
  })
}
enterAdds(nbText, () => void commit())

/** Core's Send to agent picker; the backend gives the text: the notes on this reply. */
function sendNotes() {
  view.sendToAgent({}).then(
    () => say('Sent to the agent’s queue · the notes clear once it is delivered'),
    (e) => {
      if (e?.code !== 'cancelled') say(`Can’t send the notes: ${why(e)}`)
    },
  )
}

// ── A note on the whole reply, at the drawer's foot. ──
const whole = $('whole')
const wholeAdd = $('whole-add')
whole.addEventListener('input', () => {
  wholeAdd.disabled = !whole.value.trim()
  counted(whole, $('whole-count'), 'The notes go with Send, then they are cleared.')
})
async function addWhole() {
  const text = whole.value.trim()
  if (!text || adding) return
  adding = true
  const ok = await change({ notes: 'add', text }, 'Note added · it goes with Send')
  adding = false
  if (!ok) return
  whole.value = ''
  wholeAdd.disabled = true
  counted(whole, $('whole-count'), 'The notes go with Send, then they are cleared.')
}
wholeAdd.addEventListener('click', () => void addWhole())
enterAdds(whole, () => void addWhole())

// ── Esc: the note box first, then the selection menu, then the drawer; otherwise the overlay closes. ──
view.onEscape(() => {
  if (!notebox.hidden) {
    closeNoteBox()
    return true
  }
  if (!selmenu.hidden) {
    selmenu.hidden = true
    return true
  }
  if (drawer) {
    openDrawer(false)
    if ($('drawer').contains(document.activeElement)) $('notes-btn').focus()
    return true
  }
  return false
})

async function load() {
  try {
    render(await view.request({ get: true }))
  } catch (e) {
    $('when').textContent = `Can’t read the reply: ${why(e)}`
    return
  }
  if (!shown) return
  try {
    setNotes((await view.request({ notes: 'get' }))?.notes)
  } catch (e) {
    say(`Can’t read the notes: ${why(e)}`)
  }
}

await view.ready
await load()
view.onReconnect(() => void load())
view.onMessage((m) => {
  if (m && typeof m === 'object' && 'notes' in m) {
    if (shown) setNotes(m.notes)
    return
  }
  if (!isNewer(m?.newer, shown)) return
  $('newer-when').textContent = `A newer reply came at ${time(m.newer.at)}`
  document.querySelector('.newer').hidden = false
})
$('newer').addEventListener('click', () => void load())
// Copy says what happened on itself for a moment, then reads as before.
let copyTimer = 0
function said(words) {
  const b = $('copy')
  b.textContent = words
  clearTimeout(copyTimer)
  copyTimer = setTimeout(() => (b.textContent = 'Copy as Markdown'), 1500)
}
$('copy').addEventListener('click', () => {
  if (shown) view.copy(toMarkdown(shown)).then(() => said('Copied'), () => said('Could not copy'))
})
