// The page module, served at `/sdk/<major>/view.js`: `import { view } from "/sdk/1/view.js"`. A page gets the newest
// release of the major it declares, so import by the major, never by an exact version.

import { createView, type KeyEventLike, type PortLike } from './channel.ts'
import { guardDrops } from './drops.ts'
import type { KeyLike } from './keys.ts'
import { textNotes } from './notes.ts'
import type { Registration, View } from './types.ts'

const NO_ACT: ReadonlySet<string> = new Set(['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn'])

export { AgentloftError } from '../../src/plugin/errors.ts'
export type { AgentloftErrorInit, ErrorCode } from '../../src/plugin/errors.ts'
export type * from './types.ts'

export const view: View = createView({
  hash: location.hash,
  parent: window.parent,
  root: document.documentElement,
  fetch: (url, init) => fetch(url, init),
  onWindowMessage: (listener) =>
    window.addEventListener('message', (e) =>
      listener({ source: e.source, data: e.data as unknown, ports: e.ports as readonly PortLike[] }),
    ),
  onKeyDown: (listener) =>
    window.addEventListener('keydown', (e) => listener(e as KeyLike & KeyEventLike), { capture: true }),
  // The frame is on another origin, so only the page can measure itself. It measures its content, not a box: the
  // document's scroll height never drops below the frame's, and a body set to `height: 100%` is the frame, so either
  // would let a card only grow (or, with the body's margins, grow every frame).
  isOwnFrame: (source) => {
    for (let i = 0; i < window.frames.length; i++) if (window.frames[i] === source) return true
    return false
  },
  onPress: (listener) => {
    window.addEventListener('pointerdown', (e) => e.isTrusted && listener(false), { capture: true })
    // To the browser Escape is no act, nor need a modifier alone be: the window would wait in vain for its word.
    window.addEventListener('keydown', (e) => e.isTrusted && !NO_ACT.has(e.key) && listener(false), { capture: true })
    window.addEventListener(
      'click',
      (e) => {
        const at = e.composedPath()[0]
        if (at instanceof HTMLInputElement && at.type === 'file') listener(true)
      },
      { capture: true },
    )
  },
  onDrag: (listener) => guardDrops(window, listener),
  hasGesture: () => navigator.userActivation?.isActive === true,
  onLeave: (listener) => {
    window.addEventListener('blur', listener)
    window.addEventListener('pagehide', listener)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') listener()
    })
  },
  onKeys: (listener) => {
    window.addEventListener('focus', () => listener(true))
    window.addEventListener('blur', () => listener(false))
  },
  hasKeys: () => document.hasFocus(),
  watchContentHeight: (listener) => {
    const measure = () => {
      const body = document.body
      if (body === null) return
      const range = document.createRange()
      range.selectNodeContents(body)
      const px = (el: Element | null, side: 'marginBottom' | 'paddingBottom' | 'borderBottomWidth') =>
        el === null ? 0 : parseFloat(getComputedStyle(el)[side]) || 0
      // The last child that is laid out (a page ends with its script): its bottom margin may collapse through the body.
      let last = body.lastElementChild
      while (last !== null && getComputedStyle(last).display === 'none') last = last.previousElementSibling
      const below =
        px(last, 'marginBottom') + px(body, 'paddingBottom') + px(body, 'borderBottomWidth') + px(body, 'marginBottom')
      listener(range.getBoundingClientRect().bottom + window.scrollY + below)
    }
    let queued = false
    const soon = () => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        measure()
      })
    }
    const sizes = new ResizeObserver(soon)
    const watch = () => {
      const body = document.body
      if (body === null) return
      sizes.observe(body)
      for (const child of body.children) sizes.observe(child)
      new MutationObserver((changes) => {
        for (const c of changes) for (const n of c.addedNodes) if (n.parentNode === body && n instanceof Element) sizes.observe(n)
        soon()
      }).observe(body, { childList: true, subtree: true, characterData: true, attributes: true })
      soon()
    }
    if (document.body !== null) watch()
    else document.addEventListener('DOMContentLoaded', watch, { once: true })
  },
})

/**
 * Takes the person's notes on the text under `root`, in a page of plain HTML ({@link View.takeNotes}): it tells what is
 * selected there, marks the notes and puts a number beside each. Leave 36 px free at the text's left for the numbers. The
 * page may change what is under `root` at any time; `root` itself stays. A note in a closed `<details>` opens it when the
 * person asks for it.
 */
export function takeTextNotes(root: Element): Registration {
  return textNotes(view, root)
}
