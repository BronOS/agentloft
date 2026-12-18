// Focus enters a plugin's frame only when the person moved it there: a press with the pointer on that frame, Tab, or
// this window's own move (a view opened with the keys). A page that focuses itself from its own script would otherwise
// take the keys the person is typing into a terminal; then the focus goes back where it was.
//
// This window cannot see a press inside a frame, only that the pointer is over it: so the pointer resting on a page
// while the person types elsewhere still lets that page take the focus.

const FRAME = '.vframe iframe'

/** Who hears of a frame whose page took the focus on its own: its view pauses it. */
const grabbed = new Set<(frame: HTMLIFrameElement) => void>()

/** Hear of each page that took the focus without the person's move, after the window took it back. */
export function onFrameGrab(fn: (frame: HTMLIFrameElement) => void): () => void {
  grabbed.add(fn)
  return () => void grabbed.delete(fn)
}

/** The one frame this window itself is moving the focus into, for that one move. */
let given: HTMLIFrameElement | null = null

/** Move the keys into a page's frame: the window's own move, so the guard lets it stay. */
export function giveFrameFocus(frame: HTMLIFrameElement): void {
  given = frame
  frame.focus()
}

/** Watch the focus entering plugin frames, until the returned function is called. */
export function guardFrameFocus(doc: Document = document): () => void {
  const win = doc.defaultView!
  let over: EventTarget | null = null
  let tab = false
  let was: HTMLElement | null = null

  const onOver = (e: PointerEvent) => void (over = e.target)
  const onOut = (e: PointerEvent) => {
    if (e.relatedTarget === null) over = null
  }
  const onDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') tab = true
  }
  const onUp = (e: KeyboardEvent) => {
    if (e.key === 'Tab') tab = false
  }
  const onFocusIn = (e: FocusEvent) => {
    const t = e.target
    if (!(t instanceof win.HTMLElement) || t.matches(FRAME)) return
    was = t
    // The focus is out of the frame the window moved it into: that move is over.
    given = null
  }
  const check = () => {
    const a = doc.activeElement
    if (!(a instanceof win.HTMLIFrameElement) || !a.matches(FRAME)) return
    if (given === a || tab || over === a) return
    // The frame holds the keys until this window takes them back: its element alone is not enough.
    a.blur()
    win.focus()
    if (was?.isConnected) was.focus()
    for (const fn of grabbed) fn(a)
  }
  // The focus leaving this document for a frame: the window blurs the first time, and the element that had it always
  // loses it (the window may not blur again while it is already the frame's).
  const onBlur = () => {
    // After the move: a focus changed while it is under way is overwritten by it.
    win.setTimeout(check, 0)
  }

  doc.addEventListener('pointerover', onOver, true)
  doc.addEventListener('pointerout', onOut, true)
  doc.addEventListener('keydown', onDown, true)
  doc.addEventListener('keyup', onUp, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onBlur, true)
  win.addEventListener('blur', onBlur)
  return () => {
    doc.removeEventListener('pointerover', onOver, true)
    doc.removeEventListener('pointerout', onOut, true)
    doc.removeEventListener('keydown', onDown, true)
    doc.removeEventListener('keyup', onUp, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onBlur, true)
    win.removeEventListener('blur', onBlur)
  }
}
