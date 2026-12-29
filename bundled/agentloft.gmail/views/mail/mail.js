// One conversation: its messages, the oldest first, each folded into a line but the newest. The backend (mails.js) says what there
// is; the page draws a message once and keeps it, so that the scroll place and the person's notes stay when another one comes.

import { takeTextNotes, view } from '/sdk/1/view.js'
import { draw, fill } from './draw.js'
import { fit } from './fit.js'
import { link } from './links.js'

const $ = (id) => document.getElementById(id)
const el = (tag, className = '', text = '') => Object.assign(document.createElement(tag), { className, textContent: text })
const button = (text, press) => {
  const b = el('button', 'al-small', text)
  b.type = 'button'
  b.addEventListener('click', press)
  return b
}
const plural = (n, one, many) => (n === 1 ? one : many.replace('#', String(n)))

await view.ready
const { thread, account } = view.params ?? {}
const send = (message) => view.post({ thread, ...message }).catch(() => {})
/** By id: { box, body, bar, drawn, places }, places by picture. */
const messages = new Map()
let first = true
let reading = false
let latest = []

// ---- what the backend says -------------------------------------------------------------------------------------------------

function show(head) {
  // Read anew, as after the backend was started again: what is here stays until it is there.
  if (head.state === 'loading' && messages.size) return
  tell(head)
  $('mail').hidden = head.state !== 'ready'
  if (head.state !== 'ready') {
    // Not to be shown any more, or not there yet.
    $('messages').replaceChildren()
    $('title').textContent = ''
    messages.clear()
    latest = []
    first = true
    $('news').replaceChildren()
    return
  }
  if ($('title').textContent !== head.title) $('title').textContent = head.title
  const total = head.messages.length + head.left
  $('count').hidden = total < 2
  $('count').textContent = `${total} messages${head.left ? `, of which the newest ${head.messages.length} are here. The others are in Gmail.` : ''}`
  latest = head.messages.map((m) => m.id)
  for (const [id, m] of messages) {
    if (latest.includes(id)) continue
    m.box.remove()
    messages.delete(id)
  }
  const came = []
  for (const [i, m] of head.messages.entries()) {
    if (!messages.has(m.id)) {
      const last = i === head.messages.length - 1
      const made = message(m, last)
      messages.set(m.id, made)
      const after = head.messages.slice(i + 1).find((x) => messages.has(x.id))
      $('messages').insertBefore(made.box, after ? messages.get(after.id).box : null)
      if (!first && !m.mine) came.push(m)
    }
    pictures(messages.get(m.id), m)
  }
  if (came.length) news(came.at(-1))
  void fetchBodies()
}

let slow
function tell({ state, notice }) {
  $('notice').hidden = !notice
  if (notice) {
    $('notice').dataset.tone = notice.tone ?? 'warn'
    $('notice-title').textContent = notice.title
    $('notice-text').textContent = notice.text
    $('notice-actions').hidden = !notice.again
  }
  $('waiting').hidden = state !== 'loading'
  clearTimeout(slow)
  if (state !== 'loading') return
  $('waiting').textContent = 'Reading the mail from Gmail…'
  slow = setTimeout(() => ($('waiting').textContent = 'Reading the mail from Gmail… Google lets a program ask only so much in a minute, so this can take one. The mail comes by itself.'), 6_000)
}

$('again').addEventListener('click', () => send({ do: 'again' }))

/** Newest first, one after another: the person reads that one while the others come. */
async function fetchBodies() {
  if (reading) return
  reading = true
  for (;;) {
    const id = latest.findLast((x) => !messages.get(x)?.drawn)
    const m = messages.get(id)
    if (!m) break
    const got = await view.request({ do: 'body', thread, id }).catch(() => null)
    if (messages.get(id) !== m) continue
    if (!got) break
    write(m, got)
    if (first && id === latest.at(-1)) {
      first = false
      // Below many folded ones it would be out of sight.
      if (scrollY === 0 && m.box.getBoundingClientRect().top > innerHeight * 0.6) m.box.scrollIntoView({ block: 'start' })
    }
  }
  reading = false
}

// ---- a message ---------------------------------------------------------------------------------------------------------------

function when(time) {
  const at = new Date(time)
  const now = new Date()
  const day = at.toDateString() === now.toDateString() ? {} : { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) }
  return at.toLocaleString(undefined, { ...day, hour: '2-digit', minute: '2-digit' })
}

function message(m, newest) {
  const box = el(newest ? 'article' : 'details', 'msg')
  const head = el(newest ? 'header' : 'summary')
  const who = el('h2', '', m.mine ? 'You' : m.who)
  head.append(who)
  if (m.address && !m.mine) head.append(el('span', 'address', m.address))
  if (m.time) {
    const time = el('time', '', when(m.time))
    time.dateTime = m.time
    time.title = new Date(m.time).toLocaleString()
    head.append(time)
  }
  box.setAttribute('aria-label', `${m.mine ? 'You' : m.who}${m.time ? `, ${when(m.time)}` : ''}`)
  const bar = el('div', 'bar')
  bar.hidden = true
  const frame = el('div', 'frame')
  const body = el('div', 'body')
  frame.append(body)
  box.append(head, bar, frame)
  const made = { id: m.id, box, body, bar, drawn: false, places: new Map(), barSays: '' }
  if (!newest) box.addEventListener('toggle', () => own(made))
  return made
}

function files(list, more) {
  const out = el('ul', 'files')
  out.setAttribute('aria-label', 'Attached')
  out.title = 'Attached. To open one, use Open in Gmail above.'
  for (const f of list) {
    const li = el('li', '', f.name)
    if (f.size !== null) li.append(el('span', '', sizeText(f.size)))
    out.append(li)
  }
  if (more) out.append(el('li', '', `and ${more} more`))
  return out
}
const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

function write(m, { tree, paper, cut, plain, files: attached, more, got }) {
  m.drawn = true
  m.body.classList.toggle('paper', paper)
  m.body.append(draw(tree, { link, picture: (at, id) => m.places.set(id, [...(m.places.get(id) ?? []), at]) }))
  if (!tree.length) m.body.append(el('p', 'aside', cut ? '' : 'This message has no text.'))
  if (plain) m.bar.before(el('p', 'aside', 'This mail is shown as words alone: its look was too much to make. Open in Gmail has it.'))
  if (cut) m.box.append(el('p', 'aside', 'This mail is too long to be shown in full. The rest is in Gmail.'))
  if (attached.length) m.box.append(files(attached, more))
  for (const [id, picture] of Object.entries(got)) place(m, id, picture)
  fit(m.body)
  m.body.addEventListener('scroll', () => edge(m.body), { passive: true })
  wide.observe(m.body)
  own(m)
}

/** The pictures it came with, once it is unfolded. */
function own(m) {
  if (m.drawn && !m.own && (m.box.tagName !== 'DETAILS' || m.box.open)) {
    m.own = true
    send({ do: 'own', id: m.id })
  }
}

function place(m, id, { ref, width, height }) {
  for (const at of m.places.get(id) ?? []) fill(at, view.blobUrl(ref), { width, height })
  m.places.delete(id)
  if (!m.places.size) pictures(m, {})
}

/** The lines about pictures: those on the web, which wait for the person, and those of the mail's own that did not come. */
function pictures(m, { web = { left: 0 }, own = { left: 0 } }) {
  // All are here, whatever a backend that was started again knows of it.
  if (m.drawn && !m.places.size) web = own = { left: 0 }
  const says = JSON.stringify([web, own.busy ? 0 : own])
  if (says === m.barSays) return
  m.barSays = says
  const focused = m.bar.contains(document.activeElement)
  const lines = []
  const line = (text, name, what) => {
    const at = el('div', 'line')
    at.append(el('span', '', text), ...(name ? [button(name, () => send({ do: what, id: m.id }))] : []))
    lines.push(at)
  }
  const failed = ({ failed, later, left }, what) => line(plural(failed, 'A picture could not be shown.', '# pictures could not be shown.'), later && left === failed && 'Try again', what)
  if (web.left && web.busy) line(plural(web.left, 'Loading a picture…', 'Loading # pictures…'))
  else {
    if (web.left && web.failed) failed(web, 'show')
    // Not asked for yet, or more than are shown at a time.
    const n = web.left - (web.failed ?? 0)
    if (n > 0) {
      line(
        plural(n, 'A picture on the web is not shown. It would tell the sender that you read this.', '# pictures on the web are not shown. They would tell the sender that you read this.'),
        plural(n, 'Show picture', 'Show pictures'),
        'show',
      )
    }
  }
  if (own.left && !own.busy) {
    if (own.failed) failed(own, 'own')
    if (own.rest) line(plural(own.rest, 'A picture is not shown yet.', '# pictures are not shown yet.'), plural(own.rest, 'Show it', 'Show more'), 'own')
  }
  m.bar.hidden = !lines.length
  m.bar.replaceChildren(...lines)
  if (!focused) return
  // The button is gone: the keyboard stays where it was.
  const next = m.bar.querySelector('button') ?? (lines.length ? m.bar : m.body)
  if (next.tagName !== 'BUTTON' && !next.hasAttribute('tabindex')) next.tabIndex = -1
  next.focus({ preventScroll: true })
}

/** One came while the page is open. Nothing moves by itself. */
function news(m) {
  const go = button('Show it', () => {
    messages.get(m.id)?.box.scrollIntoView({ block: 'start' })
    $('news').replaceChildren()
  })
  const hide = button('Dismiss', () => $('news').replaceChildren())
  hide.className = 'al-small al-ghost'
  $('news').replaceChildren(el('span', '', `A new message from ${m.who}`), go, hide)
}

// ---- a wide mail ---------------------------------------------------------------------------------------------------------------

/** What is wider than the page scrolls in its own frame, by the keys too. It is said, for what is out there goes to an agent as well. */
const wide = new ResizeObserver((list) => {
  for (const { target } of list) {
    fit(target)
    const over = target.scrollWidth > target.clientWidth + 1
    const { parentElement: frame } = target
    const line = frame.previousElementSibling?.matches('.wider') ? frame.previousElementSibling : null
    if (over && !line) {
      target.tabIndex = 0
      target.setAttribute('role', 'group')
      target.setAttribute('aria-label', 'A wide message')
      frame.before(el('p', 'aside wider', 'This mail is wider than the page. Scroll it to the right to see all of it.'))
    } else if (!over && line) {
      line.remove()
      for (const name of ['tabindex', 'role', 'aria-label']) target.removeAttribute(name)
    }
    edge(target)
  }
})
function edge(body) {
  body.parentElement.toggleAttribute('data-more', body.scrollLeft + body.clientWidth < body.scrollWidth - 1)
}

// ---- the start ---------------------------------------------------------------------------------------------------------------

view.onMessage((message) => {
  if (message?.head) show(message.head)
  const p = message?.picture
  const m = p && messages.get(p.message)
  if (m) place(m, p.id, p)
})
const hello = async () => {
  const head = await view.request({ do: 'hello', thread, account }).catch(() => null)
  if (head) show(head)
}
view.onReconnect(hello)
tell({ state: 'loading', notice: null })
takeTextNotes($('mail'))
await hello()
