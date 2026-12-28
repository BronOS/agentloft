// The tree's menu: at the pointer, or under what opened it. Arrows, Home and End move in it; Esc and Tab close it.

import { icon } from './icons.js'

/** The menu that is open, if one is. */
let now = null

export const menuOpen = () => now !== null

// A press outside the page is none that a popover hears of.
addEventListener('blur', closeMenu)

/** Closes it; the keys go back to what `back` gives them to. */
export function closeMenu() {
  now?.hidePopover()
}

/**
 * `items`: `{ icon, label, key, hint, danger, run }`, or null for a line. `back` gets the keys when it closes, unless what was
 * chosen took them.
 */
export function openMenu({ x, y, label, items, back }) {
  closeMenu()
  const menu = document.createElement('div')
  menu.className = 'al-menu'
  menu.popover = 'auto'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', label)
  for (const item of items) {
    if (!item) {
      menu.append(document.createElement('hr'))
      continue
    }
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `al-mi${item.danger ? ' al-danger' : ''}`
    b.setAttribute('role', 'menuitem')
    b.tabIndex = -1
    const words = document.createElement('span')
    words.className = 'al-lbl'
    words.textContent = item.label
    b.append(icon(item.icon), words)
    if (item.key) {
      const key = document.createElement('kbd')
      key.className = 'al-hint al-key'
      key.setAttribute('aria-hidden', 'true')
      key.textContent = item.key
      b.append(key)
    }
    if (item.hint) {
      const hint = document.createElement('span')
      hint.className = 'al-hint'
      hint.textContent = item.hint
      b.append(hint)
    }
    b.addEventListener('click', () => {
      menu.hidePopover()
      item.run()
    })
    menu.append(b)
  }
  const all = [...menu.querySelectorAll('.al-mi')]
  menu.addEventListener('keydown', (e) => {
    const at = all.indexOf(document.activeElement)
    const to = { ArrowDown: (at + 1) % all.length, ArrowUp: (at - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[e.key]
    if (to !== undefined) {
      e.preventDefault()
      all[to].focus()
    } else if (e.key === 'Tab') {
      e.preventDefault()
      menu.hidePopover()
    }
  })
  menu.addEventListener('pointermove', (e) => {
    const b = e.target.closest('.al-mi')
    if (b && document.activeElement !== b) b.focus({ preventScroll: true })
  })
  menu.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'closed') return
    if (now === menu) now = null
    // Closed by a press elsewhere, the keys go where that press takes them.
    if (document.hasFocus() && menu.contains(document.activeElement)) back()
    setTimeout(() => menu.remove(), 200)
  })
  document.body.append(menu)
  now = menu
  menu.showPopover()
  const { width, height } = menu.getBoundingClientRect()
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`
  all[0]?.focus({ preventScroll: true })
}
