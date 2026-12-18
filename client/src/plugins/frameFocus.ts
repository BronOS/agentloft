// Focus enters a plugin's frame only when the person moved it there: a press with the pointer on that frame, Tab, or
// this window's own move (a view opened with the keys). A page that focuses itself from its own script would otherwise
// take the keys the person is typing into a terminal; then the focus goes back where it was.
//
// This window cannot see a press inside a frame, only that the pointer came over it. A pointer that came over a frame
// and was followed by typing here is only resting there: a grab then is the page's. One left there before the person
// next types still lets that page take the focus once. The desktop app reads the mouse itself (`pressedIn`), so there a
// press inside the frame counts even where the window sees no pointer come over it.

import type { Bridge } from '@agentloft/sdk/bridge.ts'

const FRAME = '.vframe iframe'
const MODIFIERS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn'])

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

export interface GuardOptions {
  /** Where the window may see no pointer (the desktop app): whether the person pressed inside this frame a moment ago,
   * by the app's own reading of the mouse. */
  pressedIn?: (frame: HTMLIFrameElement) => Promise<boolean>
}

/** Whether the app's last press fell inside the frame's box. */
export async function pressedIn(app: Pick<Bridge, 'lastPress'>, frame: HTMLIFrameElement): Promise<boolean> {
  const p = await app.lastPress()
  if (!p) return false
  const r = frame.getBoundingClientRect()
  return p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom
}

/** Watch the focus entering plugin frames, until the returned function is called. */
export function guardFrameFocus(doc: Document = document, o: GuardOptions = {}): () => void {
  const win = doc.defaultView!
  let over: EventTarget | null = null
  // The person typed here since the pointer came over `over`: it is resting there, not pressing.
  let typed = false
  // A Tab that moved the focus, for that one move. Only one nobody kept (a terminal keeps it for its shell's completion,
  // and the focus stays), read once its keydown is done, and only until the move it makes has been checked.
  let tab = false
  // The frame the person (or this window) moved the focus into, for as long as it stays there.
  let entered: HTMLIFrameElement | null = null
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
    if (!(a instanceof win.HTMLIFrameElement) || !a.matches(FRAME) || a === entered) return
    const moved = given === a || tab || (over === a && !typed)
    given = null
    tab = false
    if (moved) {
      entered = a
      return
    }
    if (o.pressedIn) {
      void o.pressedIn(a).then(
        (inside) => (inside ? void (entered = a) : takeBack(a)),
        () => takeBack(a),
      )
      return
    }
    takeBack(a)
  }
  const takeBack = (a: HTMLIFrameElement) => {
    // The focus moved on meanwhile (an answer from the app comes later): nothing to take back.
    if (doc.activeElement !== a || a === entered) return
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
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onBlur, true)
  win.addEventListener('blur', onBlur)
  return () => {
    doc.removeEventListener('pointerover', onOver, true)
    doc.removeEventListener('pointerout', onOut, true)
    doc.removeEventListener('keydown', onDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onBlur, true)
    win.removeEventListener('blur', onBlur)
  }
}
