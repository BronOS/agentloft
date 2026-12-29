// Focus enters a plugin's frame, or a page of the Browser, only when the person moved it there: a press with the
// pointer on that frame, Tab, or this window's own move (a view opened with the keys). A page that focuses itself from its own script would otherwise
// take the keys the person is typing into a terminal; then the focus goes back where it was.
//
// This window cannot see a press inside a frame, only that the pointer came over it. A pointer that came over a frame
// and was followed by typing here is only resting there: a grab then is the page's. One left there before the person
// next types still lets that page take the focus once. The desktop app reads the mouse itself (`pressedIn`), so there a
// press inside the frame counts even where the window sees no pointer come over it.

import type { Bridge } from '@agentloft/sdk/bridge.ts'

const FRAME = '.vframe iframe, .vframe webview'
const MODIFIERS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn'])

/** Who hears of a frame whose page took the focus on its own: its view pauses it. */
const grabbed = new Set<(frame: HTMLElement) => void>()

/** Hear of each page that took the focus without the person's move, after the window took it back. */
export function onFrameGrab(fn: (frame: HTMLElement) => void): () => void {
  grabbed.add(fn)
  return () => void grabbed.delete(fn)
}

/** The guard's way back, while there is one. */
let back: (() => void) | null = null

/** A page paused for taking the focus is out of the window now. It may have taken it once more until then, and with the page
 * gone the keys would reach nothing: they go back where the person was typing. */
export function grabberGone(): void {
  back?.()
}

/** Who hears of a frame the person pressed in. */
const pressed = new Set<(frame: HTMLElement) => void>()

/** How often to look whether the focus went from one page to another, while someone hears of presses: often enough that
 * the app still knows of the press (`lastPress`). */
const LOOK_MS = 150

/** The guard's look, while there is one. */
let look: (() => void) | null = null

/** Hear of each press that moved the focus into a page: this window sees nothing else of it. */
export function onFramePress(fn: (frame: HTMLElement) => void): () => void {
  pressed.add(fn)
  // The focus going straight from one page to another makes no event in this window at all, so it is looked for.
  const timer = window.setInterval(() => look?.(), LOOK_MS)
  return () => {
    window.clearInterval(timer)
    pressed.delete(fn)
  }
}

/** The one frame this window itself is moving the focus into, for that one move. */
let given: HTMLElement | null = null

/** Move the keys into a page's frame: the window's own move, so the guard lets it stay. */
export function giveFrameFocus(frame: HTMLElement): void {
  const from = [...frame.ownerDocument.querySelectorAll<HTMLElement>(FRAME)].find((f) => f !== frame && hasKeys(f))
  // Given a second time, once its content is drawn: the document's word of it is worth as little as after the first, and
  // the page that had the keys before is still the one they were taken from.
  const again = marked?.frame === frame && frame.ownerDocument.activeElement === frame ? marked : null
  if (from || !again) taken = from ? { from, at: performance.now() } : null
  given = frame
  // By its window where the engine lets it: once the element was focused by a script, `activeElement` stays on it when the
  // person then clicks in another frame, and that click would count for this page and not for the one it was made in.
  if (frame instanceof HTMLIFrameElement) frame.contentWindow?.focus()
  marked = again && { ...again, left: false }
  if (frame.ownerDocument.activeElement === frame) return
  // WebKit refuses the other way for a page that the person has not touched yet.
  frame.focus()
  marked = { frame, said: false, left: false }
}

/** The frame that got the keys by its element, which `activeElement` stays on whatever page the person clicks in next.
 * `said`: its page has spoken of the keys since. `left`: they are gone from it. */
let marked: { frame: HTMLElement; said: boolean; left: boolean } | null = null
/** The page this window itself took the keys from last, for another. */
let taken: { from: HTMLElement; at: number } | null = null
/** For how long after that a press may still turn out to have been made in the page that had them. */
const CROSSED_MS = 500

/**
 * The person pressed in this page (the caller has the browser's word that they pressed) just as this window moved the keys
 * from it to another: an opened file's page gets them a moment after it was asked for. The press is the later wish, so the
 * keys go back, once. Whether they did.
 */
export function crossed(frame: unknown, at: number): boolean {
  if (taken === null || taken.from !== frame || over !== frame || at - taken.at > CROSSED_MS) return false
  giveFrameFocus(taken.from)
  taken = null
  return true
}

/** What the pointer came over last, as the guard sees it. */
let over: EventTarget | null = null

/** A page's word that the keys came to it or left it. */
export function saysHere(frame: HTMLElement, here: boolean): void {
  if (!marked) return
  if (marked.frame === frame) {
    marked.said = true
    marked.left = !here
  } else if (here && !marked.said && over === frame) {
    // A page still loading cannot say that the keys left it: so the word of the one under the pointer is enough.
    marked.left = true
  }
}

/**
 * Whether what the person does now is done in this frame. The document knows, but for a frame given the keys by its element:
 * once that one's page has said that they are gone, they are in the page under the pointer. Neither page alone can take a
 * click from another: the one that has the keys would have to give them up, or not have loaded yet, and the pointer has to
 * be over the other.
 */
export function hasKeys(frame: unknown): boolean {
  const active = globalThis.document?.activeElement
  if (marked && active !== marked.frame) marked = null
  return marked?.left ? over === frame : active === frame
}

export interface GuardOptions {
  /** Where the window may see no pointer (the desktop app): whether the person pressed inside this frame a moment ago,
   * by the app's own reading of the mouse. */
  pressedIn?: (frame: HTMLElement) => Promise<boolean>
}

/** Whether the app's last press fell inside the frame's box. */
export async function pressedIn(app: Pick<Bridge, 'lastPress'>, frame: HTMLElement): Promise<boolean> {
  const p = await app.lastPress()
  if (!p) return false
  const r = frame.getBoundingClientRect()
  return p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom
}

/** Watch the focus entering plugin frames, until the returned function is called. */
export function guardFrameFocus(doc: Document = document, o: GuardOptions = {}): () => void {
  const win = doc.defaultView!
  over = null
  // The person typed here since the pointer came over `over`: it is resting there, not pressing.
  let typed = false
  // A Tab that moved the focus, for that one move. Only one nobody kept (a terminal keeps it for its shell's completion,
  // and the focus stays), read once its keydown is done, and only until the move it makes has been checked.
  let tab = false
  // The frame the person (or this window) moved the focus into, for as long as it stays there.
  let entered: HTMLElement | null = null
  let was: HTMLElement | null = null

  const onOver = (e: PointerEvent) => {
    if (e.target !== over) typed = false
    over = e.target
  }
  const onOut = (e: PointerEvent) => {
    if (e.relatedTarget === null) over = null
  }
  const onDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') {
      if (!MODIFIERS.has(e.key)) typed = true
      return
    }
    // The move a Tab makes comes after its keydown, and the check of it a task later: this task runs between.
    win.setTimeout(() => {
      if (e.defaultPrevented) return
      tab = true
      win.setTimeout(() => void (tab = false), 0)
    }, 0)
  }
  const onFocusIn = (e: FocusEvent) => {
    const t = e.target
    if (!(t instanceof win.HTMLElement) || t.matches(FRAME)) return
    was = t
    // The focus is back in this window: any move into a frame is over, and a Tab has made its move.
    entered = null
    given = null
    tab = false
  }
  const check = () => {
    const a = doc.activeElement
    if (!(a instanceof win.HTMLElement) || !a.matches(FRAME) || a === entered) return
    const moved = given === a || tab
    given = null
    tab = false
    if (moved) {
      entered = a
      return
    }
    if (over === a && !typed) return press(a)
    if (o.pressedIn) {
      void o.pressedIn(a).then(
        (inside) => (inside ? press(a) : takeBack(a)),
        () => takeBack(a),
      )
      return
    }
    takeBack(a)
  }
  const press = (a: HTMLElement) => {
    entered = a
    for (const fn of pressed) fn(a)
  }
  const takeBack = (a: HTMLElement) => {
    // The focus moved on meanwhile (an answer from the app comes later): nothing to take back.
    if (doc.activeElement !== a || a === entered) return
    // The frame holds the keys until this window takes them back: its element alone is not enough.
    a.blur()
    win.focus()
    if (was?.isConnected) was.focus()
    for (const fn of grabbed) fn(a)
  }
  const wayBack = () => {
    const a = doc.activeElement
    if ((a !== null && a !== doc.body) || !was?.isConnected) return
    win.focus()
    was.focus()
  }
  back = wayBack
  // The focus leaving this document for a frame: the window blurs the first time, and the element that had it always
  // loses it (the window may not blur again while it is already the frame's).
  const onBlur = () => {
    // After the move: a focus changed while it is under way is overwritten by it.
    win.setTimeout(check, 0)
  }

  doc.addEventListener('pointerover', onOver, true)
  doc.addEventListener('pointerout', onOut, true)
  doc.addEventListener('keydown', onDown, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onBlur, true)
  win.addEventListener('blur', onBlur)
  const looking = () => {
    if (entered !== null) check()
  }
  look = looking
  return () => {
    if (look === looking) look = null
    if (back === wayBack) back = null
    doc.removeEventListener('pointerover', onOver, true)
    doc.removeEventListener('pointerout', onOut, true)
    doc.removeEventListener('keydown', onDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onBlur, true)
    win.removeEventListener('blur', onBlur)
  }
}
