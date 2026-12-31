// Focus enters a plugin's frame, or a page of the Browser, only when the person moved it there: a press with the
// pointer on that frame, Tab, or this window's own move (a view opened with the keys). A page that focuses itself from its own script would otherwise
// take the keys the person is typing into a terminal; then the focus goes back where it was.
//
// This window cannot see a press inside a frame, only that the pointer came over it. A pointer that came over a frame
// and was followed by typing here is only resting there: a grab then is the page's. One left there before the person
// next types still lets that page take the focus once. The desktop app reads the mouse itself (`pressedIn`), so there a
// press inside the frame counts even where the window sees no pointer come over it.
//
// No pointer comes over it here for a finger, nor where a page's frame is in a process of its own (Chrome). There the browser
// says who pressed (ADR 0067): it is active for a while after an act of the person's in the window or in a page. A page cannot
// make that up. What is left of an earlier act is used up as soon as the keys are where the person types.

import type { Bridge } from '@agentloft/sdk/bridge.ts'
import { ACTIVE_MS, acts, gesture, type Activation } from './gesture.ts'

const FRAME = '.vframe iframe, .vframe webview'
/** A plugin's own page. A page of the Browser is in a frame of agentloft's own, without a sandbox. */
const PLUGIN_FRAME = '.vframe iframe[sandbox]'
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

/** The page in `doc` that has the keys, but for `to`. */
const pageWithKeys = (doc: Document, to?: HTMLElement) => [...doc.querySelectorAll<HTMLElement>(FRAME)].find((f) => f !== to && hasKeys(f))

const fileOf = (el: HTMLElement) => el.closest<HTMLElement>('[data-file]')?.dataset.file
/** The window's own element that has the keys in place of a page that is not drawn yet, and the file that page is for: the element
 * may be out of the document by the time the page is there. */
let standIn: { el: HTMLElement; file: string | undefined } | null = null
/** Whether they are on their way still: with that element, or with nothing since it was drawn anew. */
const onTheWay = ({ activeElement: at, body }: Document) => standIn !== null && (at === standIn.el || (!standIn.el.isConnected && (at === null || at === body)))

/** This window moves the keys to `to`, in place of a page or the page itself: the page they are taken from by that. A file that
 * was on its way to them is let go of for another one, and the keys come from the same page still. */
function takes(to: HTMLElement, again = false): void {
  const from = pageWithKeys(to.ownerDocument, to)
  if (from) return void (taken = { from, at: performance.now(), back: false })
  if (again) return
  if (!onTheWay(to.ownerDocument)) taken = null
  else if (taken && fileOf(to) !== standIn?.file) taken = { from: taken.from, at: performance.now(), back: false }
}

/** Move the keys to an element of this window's that stands in for a page not drawn yet: from another page they are taken by
 * this already, before `giveFrameFocus` brings them to the one they are for. */
export function giveStandInFocus(el: HTMLElement): void {
  takes(el)
  standIn = { el, file: fileOf(el) }
  el.focus({ preventScroll: true })
}

/** Move the keys into a page's frame: the window's own move, so the guard lets it stay. */
export function giveFrameFocus(frame: HTMLElement): void {
  // Given a second time, once its content is drawn: the document's word of it is worth as little as after the first, and
  // the page that had the keys before is still the one they were taken from.
  const there = frame.ownerDocument.activeElement === frame
  const again = there && marked?.frame === frame ? marked : null
  takes(frame, there)
  standIn = null
  given = frame
  keys = frame
  since()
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
/** The page this window itself took the keys from last, for another, until the person acts in this window or the keys go
 * elsewhere in it. `back`: it has said since that they are there again. */
let taken: { from: HTMLElement; at: number; back: boolean } | null = null
/** For how long after that a press may still turn out to have been made in the page that had them. */
const CROSSED_MS = 500
/** How soon after its press a page has said that the keys came to it with that. */
const BACK_MS = 50

/**
 * The person pressed in this page (the caller has its word for it, and the browser's that they pressed) just as this window moved the keys
 * from it to another, or to what stands in for one: an opened file gets them a moment after it was asked for. The press is the
 * later wish, so the keys go back, once. Whether it was so.
 *
 * They go back a moment later, and only to a page that does not have them by then: often the press brought them, or the page took
 * them for it, and given once more they would leave the row or the field in it that has them.
 */
export function crossed(frame: unknown, at: number): boolean {
  if (taken === null || taken.from !== frame || (over !== frame && !blind()) || at - taken.at > CROSSED_MS) return false
  const move = taken
  setTimeout(() => {
    if (taken !== move || move.back) return
    giveFrameFocus(move.from)
    taken = null
  }, BACK_MS)
  return true
}

/** What the pointer came over last, as the guard sees it. */
let over: EventTarget | null = null
/** Whether the window may see no pointer over a page: for a finger, and where a page's frame is in a process of its own. */
let blind = () => false

/** A page's word that the keys came to it or left it. */
export function saysHere(frame: HTMLElement, here: boolean): void {
  if (here && press?.frame !== frame) press = null
  if (taken?.from === frame) taken.back = here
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

/** The animation that a press on a page's frame starts (plugins.css). */
const PRESSED = 'al-pressed'
/** How long after a press that one may begin: what was done for the press may have been before it. */
const PRESSED_LATE_MS = 50

/** The frame the person pressed in last, by the engine's word: WebKit marks it `:active`, whichever has the keys. Null once
 * the pointer went over another page, or that one says that it has the keys: the person's last act may have been there. */
let press: { frame: Element; at: number } | null = null
/** The page that surely has the keys; null: none has, 'unsure': another may. */
let keys: HTMLElement | 'unsure' | null = null
/** Since when the person did nothing in this window beside the pages, and neither the keys nor the pointer went from one page to
 * another; `quiet`: the browser spoke of no act then. */
let still = { at: -Infinity, quiet: false }
const since = (activation?: Activation) => void (still = { at: performance.now(), quiet: !gesture(activation) })
/** When the person last acted in this window beside the pages. */
let here = -Infinity
/** Whether this window has seen the pointer over a page, and whether there is a finger to press with, which it never sees there. */
let seen = false
let touch = false

/**
 * Whether the person's last act was surely made in this page, where the browser does not say it with the page's message
 * (`MessageEvent.userActivation`; Chromium does). Never the page's own word, and "no" wherever it could have been another's: then
 * the person is asked. An act that this window did not see was a press in the page under the pointer, or a key in the one with
 * the keys, so it was made here when no other page is either of them.
 */
export function actedIn(frame: unknown, activation?: Activation): boolean {
  const now = performance.now()
  if (!gesture(activation)) return false
  // A press there is not the last act once the person did something in this window: the browser speaks of that one then.
  if (press?.frame === frame && now - press!.at <= ACTIVE_MS && press!.at - PRESSED_LATE_MS > acts.spentAt && press!.at >= here) return true
  if (touch || !seen || !(still.quiet || acts.spentAt > still.at || now - still.at > ACTIVE_MS)) return false
  if (over !== frame && isFrame(over)) return false
  const active = document.activeElement
  return active === frame ? keys === frame : over === frame && !isFrame(active)
}

const isFrame = (x: unknown): x is HTMLElement => x instanceof HTMLElement && x.matches(FRAME)

export interface GuardOptions {
  /** Where the window may see no pointer (the desktop app): whether the person pressed inside this frame a moment ago,
   * by the app's own reading of the mouse. */
  pressedIn?: (frame: HTMLElement) => Promise<boolean>
  /** The browser's word of an act, how to use it up, and whether it keeps pages from the focus (tests replace them). */
  activation?: Activation
  spend?: () => void
  /** Whether something may still come of the person's last act, which needs the browser's word. */
  waits?: () => boolean
  refuses?: boolean
  /** Whether this browser may keep a page's frame in another process, and so the pointer over it from this window. */
  hides?: boolean
}

/** For how long the browser's word of a press may come after the focus it moved. Where any page may take the focus, no longer: a key
 * typed meanwhile would go to that page, and be its word. */
const WORD_MS = 100
const WORD_SOON_MS = 8
/** For how long a press here may be held before the act of it is used up all the same, and how late a finger's click is. */
const HELD_MS = 1000
const TAP_MS = 50

/** Whether this browser gives the focus to a page of another origin only right after a press in that very page. The policy came with
 * that rule: Chrome 159 has both, 151 neither. */
function refusesGrabs(doc: Document): boolean {
  const d = doc as unknown as Partial<Record<'permissionsPolicy' | 'featurePolicy', { features(): string[] }>>
  return (d.permissionsPolicy ?? d.featurePolicy)?.features().includes('focus-without-user-activation') ?? false
}

/** Where keys are typed: a terminal, a field. */
const TYPED_IN = 'textarea, input:not([type=button], [type=submit], [type=checkbox], [type=radio], [type=file], [type=range], [type=color]), [contenteditable=true]'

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
  press = null
  keys = null
  taken = standIn = null
  here = -Infinity
  still = { at: -Infinity, quiet: false }
  touch = win.navigator.maxTouchPoints > 0 || (win.matchMedia?.('(any-pointer: coarse)').matches ?? false)
  // The person typed here since the pointer came over `over`: it is resting there, not pressing.
  let typed = false
  // A Tab that moved the focus, for that one move. Only one nobody kept (a terminal keeps it for its shell's completion,
  // and the focus stays), read once its keydown is done, and only until the move it makes has been checked.
  let tab = false
  // The frame the person (or this window) moved the focus into, for as long as it stays there.
  let entered: HTMLElement | null = null
  let was: HTMLElement | null = null

  const refuses = o.refuses ?? refusesGrabs(doc)
  const hides = o.hides ?? /\bChrome\//.test(win.navigator.userAgent)
  const spend = o.spend ?? (() => acts.spend())
  const waits = o.waits ?? (() => acts.waits())
  /** The person's last press here was a finger's or a pen's, or there is nothing else to press with. */
  let finger = win.matchMedia?.('(hover: none)').matches ?? false
  /** The pointer was seen over a plugin's frame: it always is, then. Over a page of the Browser it is seen anyway: its outer frame is ours. */
  seen = false
  const byWordHere = () => finger || (hides && !seen)
  blind = byWordHere
  /** A page had the keys since: an act made in it may still be good for taking them once more. */
  let leftover = false
  /** Whether the browser's word may be of something else than a press in a page: of the person's own acts here, or of one in a page
   * that brought no focus (a tap beside its fields). The app reads the mouse itself. */
  const doubtful = () => !o.pressedIn && (leftover || byWordHere())
  /** The keys are where the person types, and the act that brought them there is not used up yet: a page's it is not. */
  let due = 0
  const typing = () => was?.matches(TYPED_IN) === true && doc.activeElement === was
  const settle = () => {
    due = 0
    // It was for something else (a button, a menu that closed), or a link may still come of it: the person's link is worth more than
    // what a page may do meanwhile.
    if (!typing() || waits()) return
    leftover = false
    spend()
  }
  /** Uses it up once the key or the press has done its work here, which may need the act (a link in a terminal). */
  const typesHere = (ms: number) => {
    win.clearTimeout(due)
    due = win.setTimeout(settle, ms)
  }
  let down = false
  const onPress = (e: PointerEvent) => {
    finger = e.pointerType !== 'mouse'
    down = true
    if (typing() && doubtful()) typesHere(HELD_MS)
  }
  // A finger's click comes after its pointer is gone.
  const onUp = () => {
    down = false
    if (due !== 0) typesHere(finger ? TAP_MS : 0)
  }
  const onClick = () => {
    if (due !== 0 || (typing() && doubtful())) typesHere(0)
  }

  /** The pointer is over something else now. */
  const goes = (to: EventTarget | null) => {
    const from = over
    over = to
    if (isFrame(to) && to !== press?.frame) press = null
    if (from === to || !(isFrame(from) || isFrame(to))) return
    const a = doc.activeElement
    // In another page a press may have taken the keys, and the document may stay on the one it was told to focus.
    if (isFrame(a) && (a !== keys || (marked?.frame === a && [from, to].some((x) => isFrame(x) && x !== a)))) keys = 'unsure'
    since(o.activation)
  }
  const onOver = (e: PointerEvent) => {
    if (e.target instanceof win.Element && e.target.matches(PLUGIN_FRAME)) seen = true
    if (e.target !== over) typed = false
    goes(e.target)
  }
  const onOut = (e: PointerEvent) => {
    if (e.relatedTarget === null) goes(null)
  }
  const onDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') {
      if (MODIFIERS.has(e.key)) return
      typed = true
      if (doubtful()) typesHere(0)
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
    if (t !== standIn?.el) taken = standIn = null
    was = t
    keys = null
    // The focus is back in this window: any move into a frame is over, and a Tab has made its move.
    entered = null
    given = null
    tab = false
    if (t.matches(TYPED_IN) && doubtful()) typesHere(down ? HELD_MS : 0)
  }
  const check = (): void => {
    const a = doc.activeElement
    if (!(a instanceof win.HTMLElement) || !a.matches(FRAME) || a === entered) return
    const moved = given === a || tab
    given = null
    tab = false
    if (moved) {
      entered = a
      keys = a
      leftover = true
      return
    }
    if (over === a && !typed) return enter(a)
    if (o.pressedIn) {
      void o.pressedIn(a).then(
        (inside) => (inside ? enter(a) : takeBack(a)),
        () => takeBack(a),
      )
      return
    }
    if (refuses || byWordHere()) return byWord(a, performance.now())
    takeBack(a)
  }
  /** Whose move it was, by the browser's word, which may be on its way still. */
  const byWord = (a: HTMLElement, at: number): void => {
    if (doc.activeElement !== a || a === entered) return
    // This window gave it the keys meanwhile.
    if (given === a) return check()
    if (due !== 0) return takeBack(a)
    if (gesture(o.activation)) enter(a)
    else if (performance.now() - at < (refuses ? WORD_MS : WORD_SOON_MS)) win.setTimeout(byWord, 4, a, at)
    else takeBack(a)
  }
  const enter = (a: HTMLElement) => {
    entered = a
    // From another page, it may have been a key there and this one's own doing.
    keys = keys === null || keys === a ? a : 'unsure'
    leftover = true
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

  /** An act here, whatever the window does with it: none in a page. Its end too, though WebKit speaks of the beginning alone (measured
   * in 27.2, 2026-12-30: neither the button nor the key going up renews its word or prolongs it): another engine may not. */
  const onAct = (e: Event) => {
    still = { at: (here = performance.now()), quiet: false }
    // What the browser speaks of from now on is this one: a finger acts as it is lifted. Not what is let go of here and was pressed in
    // a page, nor a press on that page's own frame: Chrome tells this window of one while the frame is not laid out in its process yet.
    const presses = e.type === 'pointerdown' || (e.type === 'pointerup' && down)
    if ((presses && e.target !== taken?.from) || e.type === 'keydown') taken = null
  }
  const ACTS = ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup']
  const onPressed = (e: AnimationEvent) => {
    if (e.animationName !== PRESSED || !isFrame(e.target)) return
    press = { frame: e.target, at: performance.now() }
    if (marked?.frame === doc.activeElement) keys = keys === e.target ? keys : 'unsure'
    else if (doc.activeElement === e.target) keys = e.target
    since(o.activation)
  }

  for (const t of ACTS) win.addEventListener(t, onAct, true)
  doc.addEventListener('animationstart', onPressed, true)
  doc.addEventListener('pointerdown', onPress, true)
  doc.addEventListener('pointerup', onUp, true)
  doc.addEventListener('pointercancel', onUp, true)
  doc.addEventListener('click', onClick, true)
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
    blind = () => false
    for (const t of ACTS) win.removeEventListener(t, onAct, true)
    doc.removeEventListener('animationstart', onPressed, true)
    doc.removeEventListener('pointerdown', onPress, true)
    doc.removeEventListener('pointerup', onUp, true)
    doc.removeEventListener('pointercancel', onUp, true)
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('pointerover', onOver, true)
    doc.removeEventListener('pointerout', onOut, true)
    doc.removeEventListener('keydown', onDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onBlur, true)
    win.removeEventListener('blur', onBlur)
  }
}
