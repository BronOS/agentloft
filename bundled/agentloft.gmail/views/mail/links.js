// What a link of a mail does. It is no `<a href>` in the page (draw.js), so what a browser offers for one is made here: where it
// goes is said while it is pointed at or has the keys, a press opens it, and its address can be copied by its menu or by the keys.

import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
const MAC = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform)

/** The one that is pointed at, or else has the keys: { at, href }. */
let now = null
let menu = null
let quiet

const selected = () => !(document.getSelection()?.isCollapsed ?? true)

function say(at, href) {
  now = { at, href }
  const how = Object.assign(document.createElement('span'), { textContent: `${MAC ? '⌘C' : 'Ctrl+C'} or right-click to copy` })
  $('goes').replaceChildren(href, how)
  $('goes').hidden = false
  $('copied').textContent = ''
}

function hush(at) {
  if (now?.at !== at || menu) return
  now = null
  $('goes').hidden = true
  // Back to the one with the keys, when the pointer has left another.
  const focused = document.activeElement
  if (focused !== at && links.has(focused)) say(focused, links.get(focused))
}

const go = (href) => void view.openUrl(href).catch(() => {})

async function copy(href) {
  clearTimeout(quiet)
  const done = await view.copy(href).then(() => true, () => false)
  $('goes').hidden = true
  $('copied').textContent = done ? 'Address copied' : 'The address was not copied. Try once more.'
  quiet = setTimeout(() => ($('copied').textContent = ''), 2_500)
}

/** At the pointer, or under the link when the keys asked for it. */
function open(at, href, { clientX, clientY }) {
  menu?.hidePopover()
  const box = Object.assign(document.createElement('div'), { className: 'al-menu', popover: 'auto' })
  box.setAttribute('role', 'menu')
  box.setAttribute('aria-label', 'Link')
  const items = [['Open', () => go(href)], ['Copy address', () => copy(href)]].map(([label, run]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'al-mi', tabIndex: -1 })
    b.setAttribute('role', 'menuitem')
    b.append(Object.assign(document.createElement('span'), { className: 'al-lbl', textContent: label }))
    b.addEventListener('click', () => {
      box.hidePopover()
      run()
    })
    b.addEventListener('pointermove', () => b.focus({ preventScroll: true }))
    return b
  })
  box.append(...items)
  box.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement)
    const to = { ArrowDown: (i + 1) % items.length, ArrowUp: (i + items.length - 1) % items.length, Home: 0, End: items.length - 1 }[e.key]
    if (to === undefined && e.key !== 'Tab') return
    e.preventDefault()
    if (to === undefined) box.hidePopover()
    else items[to].focus()
  })
  box.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'closed' || menu !== box) return
    menu = null
    if (box.contains(document.activeElement)) at.focus({ preventScroll: true })
    else hush(at)
    setTimeout(() => box.remove(), 200)
  })
  document.body.append(box)
  menu = box
  box.showPopover()
  const under = at.getClientRects()[0]
  const [x, y] = clientX || clientY ? [clientX, clientY] : [under.left, under.bottom + 4]
  const { width, height } = box.getBoundingClientRect()
  Object.assign(box.style, { margin: 0, positionArea: 'none', left: `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`, top: `${Math.max(4, Math.min(y, innerHeight - height - 4))}px` })
  items[0].focus({ preventScroll: true })
}

const links = new WeakMap()

/** Makes a link of an element that says it is one. */
export function link(at, href) {
  links.set(at, href)
  at.setAttribute('aria-describedby', 'goes')
  for (const type of ['pointerenter', 'focus']) at.addEventListener(type, () => menu || say(at, href))
  for (const type of ['pointerleave', 'blur']) at.addEventListener(type, () => hush(at))
  // The end of a selection for a note is no press.
  at.addEventListener('click', () => selected() || go(href))
  at.addEventListener('contextmenu', (e) => {
    // On words that are selected it is the browser's own, for them.
    if (selected()) return
    e.preventDefault()
    open(at, href, e)
  })
  at.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === at) go(href)
  })
}

addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'c' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || menu || !now?.at.isConnected || selected()) return
  e.preventDefault()
  void copy(now.href)
})
