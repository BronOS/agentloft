import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acts } from './gesture.ts'
import { crossed, giveFrameFocus, grabberGone, guardFrameFocus, hasKeys, onFrameGrab, onFramePress, saysHere } from './frameFocus.ts'

let off: (() => void) | null = null
let term: HTMLTextAreaElement
let frame: HTMLIFrameElement

beforeEach(() => {
  document.body.innerHTML = '<textarea id="term"></textarea><div class="vframe"><iframe title="page"></iframe></div>'
  term = document.querySelector('#term')!
  frame = document.querySelector('iframe')!
  vi.useFakeTimers()
  off = guardFrameFocus()
})
afterEach(() => {
  off?.()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

/** The page focusing itself from its own script: the frame becomes the active element, and this window blurs. */
function pageTakesFocus() {
  frame.focus()
  window.dispatchEvent(new FocusEvent('blur'))
  vi.advanceTimersByTime(20)
}

const over = (el: Element) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))

describe('the act that brought a page the keys is none in that page', () => {
  const word = { isActive: false }
  beforeEach(() => {
    vi.useRealTimers()
    frame.setAttribute('sandbox', 'allow-scripts')
    Object.defineProperty(navigator, 'userActivation', { value: word, configurable: true })
    HTMLInputElement.prototype.showPicker = () => void (word.isActive = false)
  })
  afterEach(() => {
    word.isActive = false
    acts.spend()
    Reflect.deleteProperty(navigator, 'userActivation')
    Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
  })
  const follow = () => acts.follow(word.isActive)
  /** What the page is told of its focus, and asks for at once. */
  const asOnFocus = (move: () => void) => {
    const got: boolean[] = []
    const ask = () => void (document.activeElement === frame && got.push(follow()))
    frame.addEventListener('focus', ask)
    word.isActive = true
    move()
    frame.removeEventListener('focus', ask)
    return [...got, follow()]
  }

  it('a click on its tab, a dialog that closes, or Tab', () => {
    expect(asOnFocus(() => giveFrameFocus(frame))).toEqual([false, false])
    word.isActive = true
    expect(follow(), 'the next click').toBe(true)
    term.focus()
    expect(asOnFocus(() => frame.focus()).at(-1)).toBe(false)
    acts.spend()
    term.focus()
    word.isActive = true
    term.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    // As browsers do it: the element is the active one, and this window hears of it only by its own blur.
    vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame)
    window.dispatchEvent(new FocusEvent('blur'))
    expect([word.isActive, follow()]).toEqual([false, false])
    vi.restoreAllMocks()
  })

  it('keys given a second time take nothing from a click made there since', () => {
    giveFrameFocus(frame)
    word.isActive = true
    giveFrameFocus(frame)
    expect(follow()).toBe(true)
  })

  it('a press in the page that had them, on its way still, counts there once the keys are back', () => {
    const tree = document.createElement('iframe')
    frame.before(tree)
    giveFrameFocus(tree)
    over(tree)
    word.isActive = true
    giveFrameFocus(frame)
    expect(follow()).toBe(false)
    expect(crossed(tree, performance.now())).toBe(true)
    expect(follow()).toBe(true)
  })
})

describe('whose click it is', () => {
  it('in a browser that stays on the frame it was told to focus, the page’s word and the pointer say it', () => {
    const other = document.createElement('iframe')
    frame.parentElement!.append(other)
    // As WebKit: the frame's own window does not take them.
    giveFrameFocus(frame)
    expect(document.activeElement).toBe(frame)
    saysHere(frame, true)
    over(other)
    // Resting there is not enough: the person types in the first.
    expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
    saysHere(other, true)
    expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
    saysHere(frame, false)
    expect([hasKeys(frame), hasKeys(other)]).toEqual([false, true])
    saysHere(frame, true)
    expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
    saysHere(frame, false)
    term.focus()
    expect([hasKeys(frame), hasKeys(other)]).toEqual([false, false])
  })
})

it('keys given to a page a second time, once its content is drawn, leave the next click where it was made', () => {
  const tree = document.createElement('iframe')
  frame.parentElement!.append(tree)
  giveFrameFocus(tree)
  over(tree)
  giveFrameFocus(frame)
  giveFrameFocus(frame)
  // A press in the tree that crossed with the first of them still gets the keys back.
  expect(crossed(tree, performance.now())).toBe(true)
  giveFrameFocus(frame)
  saysHere(frame, true)
  giveFrameFocus(frame)
  expect([hasKeys(frame), hasKeys(tree)]).toEqual([true, false])
  // The person clicks in the tree: the document stays on the other one.
  saysHere(tree, true)
  saysHere(frame, false)
  expect(document.activeElement).toBe(frame)
  expect([hasKeys(frame), hasKeys(tree)]).toEqual([false, true])
  // And back by a key, as Enter on the file that is open already.
  giveFrameFocus(frame)
  expect([hasKeys(frame), hasKeys(tree)]).toEqual([true, false])
})

it('a page still loading cannot say that the keys left it: the word of the page under the pointer is enough until it speaks', () => {
  const other = document.createElement('iframe')
  frame.parentElement!.append(other)
  giveFrameFocus(frame)
  // Not under the pointer: no.
  saysHere(other, true)
  expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
  over(other)
  expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
  saysHere(other, true)
  expect([hasKeys(frame), hasKeys(other)]).toEqual([false, true])
  // It has loaded, and has them.
  saysHere(frame, true)
  expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
  saysHere(other, true)
  expect([hasKeys(frame), hasKeys(other)]).toEqual([true, false])
})

it('a press that crossed with this window’s own move of the keys gets them back, once, and only under the pointer', () => {
  const opened = document.createElement('iframe')
  frame.parentElement!.append(opened)
  giveFrameFocus(frame)
  // Nothing was taken from it.
  over(frame)
  expect(crossed(frame, performance.now())).toBe(false)
  giveFrameFocus(opened)
  expect([hasKeys(frame), hasKeys(opened)]).toEqual([false, true])
  over(opened)
  expect(crossed(frame, performance.now()), 'the pointer is elsewhere').toBe(false)
  over(frame)
  expect(crossed(opened, performance.now()), 'not the page they were taken from').toBe(false)
  expect(crossed(frame, performance.now() + 600), 'long after').toBe(false)
  expect(crossed(frame, performance.now())).toBe(true)
  expect([hasKeys(frame), hasKeys(opened)]).toEqual([true, false])
  over(opened)
  expect(crossed(opened, performance.now()), 'the page that lost them again takes nothing').toBe(false)
  expect(crossed(frame, performance.now())).toBe(false)
})

const pointer = (type: 'pointerdown' | 'pointerup', kind: 'touch' | 'mouse', at: Element) => at.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: kind }))
const grabs = () => {
  const all: HTMLElement[] = []
  return { all, stop: onFrameGrab((f) => void all.push(f)) }
}

describe('focus entering a plugin’s frame', () => {
  it('a page that takes the focus on its own gives it back to where the person was typing', { timeout: 2000 }, () => {
    over(term)
    term.focus()
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
  })

  it('a page that has them once more as it is taken away leaves them where the person was typing', { timeout: 2000 }, () => {
    over(term)
    term.focus()
    pageTakesFocus()
    // Before the window's look at it, the page is gone.
    frame.focus()
    window.dispatchEvent(new FocusEvent('blur'))
    frame.remove()
    grabberGone()
    expect(document.activeElement).toBe(term)
    // Where the person has gone meanwhile they stay.
    const button = document.body.appendChild(document.createElement('button'))
    button.focus()
    grabberGone()
    expect(document.activeElement).toBe(button)
  })

  it('a grab it took back is told to whoever pauses that page; a move the person made is not', { timeout: 2000 }, () => {
    const grabbed: HTMLElement[] = []
    const stop = onFrameGrab((f) => void grabbed.push(f))
    over(term)
    term.focus()
    pageTakesFocus()
    expect(grabbed).toEqual([frame])
    term.focus()
    over(frame)
    pageTakesFocus()
    expect(grabbed).toEqual([frame])
    stop()
  })

  it('takes it back again each time the page takes it, the window not blurring again', { timeout: 2000 }, () => {
    over(term)
    term.focus()
    pageTakesFocus()
    frame.focus()
    term.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    vi.runAllTimers()
    expect(document.activeElement).toBe(term)
  })

  it('stays where the person clicked: the pointer is on that frame', { timeout: 2000 }, () => {
    term.focus()
    over(frame)
    pageTakesFocus()
    expect(document.activeElement).toBe(frame)
  })

  it('a press in a frame is told; a grab, a Tab and this window’s own move are not', { timeout: 2000 }, () => {
    const pressed: HTMLElement[] = []
    const stop = onFramePress((f) => void pressed.push(f))
    over(term)
    term.focus()
    pageTakesFocus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    pageTakesFocus()
    term.focus()
    giveFrameFocus(frame)
    pageTakesFocus()
    expect(pressed).toEqual([])
    term.focus()
    over(frame)
    pageTakesFocus()
    expect(pressed).toEqual([frame])
    stop()
  })

  it('a press that goes straight from one page to another, which this window is told nothing of, is found', { timeout: 2000 }, () => {
    document.body.insertAdjacentHTML('beforeend', '<div class="vframe"><iframe title="other"></iframe></div>')
    const other = document.querySelector<HTMLIFrameElement>('[title="other"]')!
    const pressed: HTMLElement[] = []
    const stop = onFramePress((f) => void pressed.push(f))
    over(frame)
    pageTakesFocus()
    over(other)
    // The active element alone changes: no event comes here.
    vi.spyOn(document, 'activeElement', 'get').mockReturnValue(other)
    vi.advanceTimersByTime(200)
    expect(pressed).toEqual([frame, other])
    vi.advanceTimersByTime(1000)
    expect(pressed).toEqual([frame, other])
    vi.restoreAllMocks()
    stop()
  })

  it('stays when the person moved it there with Tab, and only for that move', { timeout: 2000 }, () => {
    term.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    pageTakesFocus()
    expect(document.activeElement).toBe(frame)
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', bubbles: true }))
    term.focus()
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
  })

  it('a Tab into a frame lets that one move through: its keyup goes to the page, and later grabs are still caught', { timeout: 2000 }, () => {
    term.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    pageTakesFocus()
    expect(document.activeElement).toBe(frame)
    // No keyup here: the page got it. The person goes back to the terminal; the page grabs again.
    term.focus()
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
  })

  it('a Tab the terminal keeps (completion: the focus stays) lets no grab through before its keyup', { timeout: 2000 }, () => {
    const grabbed: HTMLElement[] = []
    const stop = onFrameGrab((f) => void grabbed.push(f))
    // The terminal keeps Tab for its shell's completion.
    term.addEventListener('keydown', (e) => e.key === 'Tab' && e.preventDefault())
    term.focus()
    term.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }))
    term.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    vi.runAllTimers()
    // Tab still held: the page grabs.
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
    expect(grabbed).toEqual([frame])
    stop()
  })

    it('a pointer resting on a frame while the person types elsewhere lets no grab through', { timeout: 2000 }, () => {
    term.focus()
    over(frame)
    term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
    // The pointer comes over the frame anew, and the person clicks in it: that move stays.
    over(term)
    over(frame)
    pageTakesFocus()
    expect(document.activeElement).toBe(frame)
  })

  it('where the window sees no pointer (the desktop app), a press the app saw inside that frame is the person’s', { timeout: 2000 }, async () => {
    off?.()
    let inside = true
    const asked: HTMLElement[] = []
    off = guardFrameFocus(document, { pressedIn: async (f) => (asked.push(f), inside) })
    term.focus()
    pageTakesFocus()
    await vi.runAllTimersAsync()
    expect(document.activeElement).toBe(frame)
    // Asked about that frame (once per sign of the move: the element losing the focus, the window blurring).
    expect(new Set(asked)).toEqual(new Set([frame]))
    term.focus()
    inside = false
    pageTakesFocus()
    await vi.runAllTimersAsync()
    expect(document.activeElement).toBe(term)
  })

  // No pointer comes over a frame for a finger, nor for a mouse where the frame is in a process of its own (Chrome).
  describe('where the window sees no pointer over a frame', () => {
    const word = { userActivation: { isActive: false, hasBeenActive: true } }
    /** The browser's word of an act, until this window uses it up. */
    const act = (on: boolean) => (word.userActivation.isActive = on)
    let waits = false
    const guard = (refuses: boolean, hides = false) => {
      off?.()
      waits = false
      act(false)
      off = guardFrameFocus(document, { activation: word, refuses, hides, spend: () => act(false), waits: () => waits })
    }

    it('a press in the page is known by the browser’s word, each time the person comes back to it', { timeout: 2000 }, () => {
      guard(true, true)
      const g = grabs()
      for (let i = 0; i < 3; i++) {
        over(term)
        term.focus()
        term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
        vi.runAllTimers()
        act(true)
        pageTakesFocus()
        expect(document.activeElement).toBe(frame)
      }
      expect(g.all).toEqual([])
      g.stop()
    })

    it('the word may come a moment after the focus; without one the focus is taken back', { timeout: 2000 }, () => {
      guard(true, true)
      term.focus()
      frame.focus()
      window.dispatchEvent(new FocusEvent('blur'))
      vi.advanceTimersByTime(20)
      act(true)
      vi.advanceTimersByTime(10)
      expect(document.activeElement).toBe(frame)
      term.focus()
      act(false)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
    })

    it('what is left of a press in the page is no press once the person is back where they type', { timeout: 2000 }, () => {
      guard(true, true)
      const g = grabs()
      term.focus()
      act(true)
      pageTakesFocus()
      expect(document.activeElement).toBe(frame)
      // The person clicks the terminal, which the browser calls an act as well.
      pointer('pointerdown', 'mouse', term)
      act(true)
      term.focus()
      // While the button is down, too: the act is not used up before the click has done its work.
      pageTakesFocus()
      expect(document.activeElement).toBe(term)
      expect(word.userActivation.isActive).toBe(true)
      pointer('pointerup', 'mouse', term)
      vi.advanceTimersByTime(1)
      expect(word.userActivation.isActive).toBe(false)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
      expect(g.all).toEqual([frame, frame])
      g.stop()
    })

    it('a mouse, in a browser that hides the pointer and lets pages grab: a press stays, typing here speaks for no page', { timeout: 2000 }, () => {
      guard(false, true)
      const g = grabs()
      for (let i = 0; i < 2; i++) {
        pointer('pointerdown', 'mouse', term)
        act(true)
        term.focus()
        pointer('pointerup', 'mouse', term)
        act(true)
        term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
        vi.advanceTimersByTime(1)
        act(true)
        pageTakesFocus()
        expect(document.activeElement).toBe(frame)
      }
      expect(g.all).toEqual([])
      term.focus()
      vi.advanceTimersByTime(1)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
      // Once it showed the pointer over a page, it does so for each press: the word alone is not enough.
      frame.setAttribute('sandbox', 'allow-scripts')
      over(frame)
      over(term)
      act(true)
      pageTakesFocus()
      expect(document.activeElement).toBe(term)
      expect(g.all).toEqual([frame, frame])
      g.stop()
    })

    it('uses no act up that something may still come of, nor one that took the keys out of the field', { timeout: 2000 }, () => {
      guard(true, true)
      term.focus()
      vi.advanceTimersByTime(1)
      waits = true
      act(true)
      term.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      vi.advanceTimersByTime(1)
      expect(word.userActivation.isActive).toBe(true)
      waits = false
      const button = document.body.appendChild(document.createElement('button'))
      pointer('pointerdown', 'mouse', button)
      button.focus()
      pointer('pointerup', 'mouse', button)
      vi.advanceTimersByTime(1)
      expect(word.userActivation.isActive).toBe(true)
      term.focus()
      vi.advanceTimersByTime(1)
      expect(word.userActivation.isActive).toBe(false)
    })

    it('a tap in a page that brought no focus is no press once the person typed here', { timeout: 2000 }, () => {
      guard(true, true)
      term.focus()
      vi.advanceTimersByTime(1)
      act(true)
      term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      vi.advanceTimersByTime(1)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
    })

    it('a press that crossed with this window’s own move of the keys gets them back without a pointer', () => {
      guard(true, true)
      const tree = document.createElement('iframe')
      frame.parentElement!.append(tree)
      giveFrameFocus(tree)
      giveFrameFocus(frame)
      expect(crossed(frame, performance.now())).toBe(false)
      expect(crossed(tree, performance.now())).toBe(true)
      expect(crossed(tree, performance.now())).toBe(false)
    })

    it('a finger: a tap in the page is a press, a grab while the person types is not, in a browser that lets pages grab', { timeout: 2000 }, () => {
      guard(false)
      const g = grabs()
      pointer('pointerdown', 'touch', term)
      term.focus()
      act(true)
      pointer('pointerup', 'touch', term)
      term.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      vi.advanceTimersByTime(1)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
      act(true)
      term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      vi.advanceTimersByTime(1)
      pageTakesFocus()
      vi.advanceTimersByTime(200)
      expect(document.activeElement).toBe(term)
      expect(g.all).toEqual([frame, frame])
      act(true)
      pageTakesFocus()
      expect(document.activeElement).toBe(frame)
      expect(g.all).toHaveLength(2)
      g.stop()
    })

    it('a mouse, in a browser that lets pages grab and shows the pointer: the word alone is not enough', { timeout: 2000 }, () => {
      guard(false)
      pointer('pointerdown', 'mouse', term)
      over(term)
      term.focus()
      act(true)
      pageTakesFocus()
      expect(document.activeElement).toBe(term)
    })
  })

    it('stays when the window itself moved it there (a view opened with the keys), and only that once', { timeout: 2000 }, () => {
    term.focus()
    giveFrameFocus(frame)
    window.dispatchEvent(new FocusEvent('blur'))
    vi.runAllTimers()
    expect(document.activeElement).toBe(frame)
    term.focus()
    pageTakesFocus()
    expect(document.activeElement).toBe(term)
  })
})
