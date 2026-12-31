import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_MS, acts } from './gesture.ts'
import { actedIn, crossed, giveFrameFocus, giveStandInFocus, grabberGone, guardFrameFocus, hasKeys, onFrameGrab, onFramePress, saysHere } from './frameFocus.ts'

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

/** The press crossed with this window's move of the keys, and they had the time to go back. */
function wentBack(f: HTMLElement): boolean {
  const was = crossed(f, performance.now())
  vi.advanceTimersByTime(50)
  return was
}

const over = (el: Element) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))

/** WebKit marks the frame as pressed; `late`: this window hears of it with the next drawing. */
const marks = (f: HTMLElement) => f.dispatchEvent(Object.assign(new Event('animationstart', { bubbles: true }), { animationName: 'al-pressed' }))
/** What came of the act used it up. */
const used = () => {
  acts.spend()
  vi.advanceTimersByTime(100)
}

describe('an act that was surely made in this page (Safari: elsewhere the browser says it with the message)', () => {
  const word = { isActive: false }
  let other: HTMLIFrameElement
  let button: HTMLButtonElement
  beforeEach(() => {
    Object.defineProperty(navigator, 'userActivation', { value: word, configurable: true })
    HTMLInputElement.prototype.showPicker = () => void (word.isActive = false)
    for (const f of [frame, (other = document.createElement('iframe'))]) f.setAttribute('sandbox', 'allow-scripts')
    frame.after(other)
    button = document.body.appendChild(document.createElement('button'))
    // The clock of each test is its own.
    acts.spend()
    // This window has seen the pointer over a page, as it always does where it can.
    over(other)
    over(button)
    vi.advanceTimersByTime(ACTIVE_MS + 1)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    word.isActive = false
    acts.spend()
    Reflect.deleteProperty(navigator, 'userActivation')
    Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
  })
  /** A click in a page. `quick`: over before the frame was drawn as pressed. */
  const clicks = (f: HTMLElement, { quick = false, focus = true } = {}) => {
    over(f)
    word.isActive = true
    if (focus) {
      f.focus()
      window.dispatchEvent(new FocusEvent('blur'))
    }
    if (!quick) marks(f)
    vi.advanceTimersByTime(20)
  }
  /** A press on core's own button. */
  const core = (kind: 'mouse' | 'touch' = 'mouse') => {
    over(button)
    word.isActive = true
    pointer('pointerdown', kind, button)
    pointer('pointerup', kind, button)
    button.click()
  }
  const both = () => [actedIn(frame), actedIn(other)]

  it('a click there, slow or quick, also right after a click on a tab, or in the page beside', () => {
    core()
    giveFrameFocus(frame)
    expect(both(), 'the tab').toEqual([false, false])
    clicks(frame)
    expect(both()).toEqual([true, false])
    used()
    clicks(other)
    expect(both()).toEqual([false, true])
    used()
    vi.advanceTimersByTime(ACTIVE_MS + 1)
    term.focus()
    clicks(frame, { quick: true })
    expect(both()).toEqual([true, false])
  })

  it('a click there after a dialog closed, which gave the keys to a page', () => {
    button.focus()
    core()
    used()
    giveFrameFocus(frame)
    clicks(frame)
    expect(both()).toEqual([true, false])
  })

  it('a click that leaves the keys where they are, as one on a button of an editor’s bar', () => {
    clicks(other)
    used()
    clicks(frame, { focus: false })
    expect(both()).toEqual([true, false])
  })

  it('a key there, once the click that brought the keys is over; not one in the page beside', () => {
    core()
    giveFrameFocus(frame)
    expect(both()).toEqual([false, false])
    vi.advanceTimersByTime(ACTIVE_MS + 1)
    expect(both()).toEqual([true, false])
    // The mouse went over the page beside: where it may have been pressed too quickly to see, the person is asked.
    word.isActive = false
    over(other)
    word.isActive = true
    expect(both()).toEqual([false, false])
  })

  it('no act at all is none', () => {
    clicks(frame)
    word.isActive = false
    expect(both()).toEqual([false, false])
  })

  it('attack: a page takes the keys while the person types here, before the guard has judged it', () => {
    term.focus()
    word.isActive = true
    term.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    frame.focus()
    window.dispatchEvent(new FocusEvent('blur'))
    expect([document.activeElement === frame, actedIn(frame)]).toEqual([true, false])
    vi.advanceTimersByTime(20)
    expect(actedIn(frame)).toBe(false)
  })

  it('attack: a press there is not the last act once the person did something here, though nothing came of it', () => {
    for (const act of [() => core(), () => term.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))]) {
      clicks(frame)
      expect(both()).toEqual([true, false])
      vi.advanceTimersByTime(1000)
      word.isActive = true
      act()
      // The page only now follows its link.
      vi.advanceTimersByTime(500)
      expect(both()).toEqual([false, false])
      used()
      vi.advanceTimersByTime(ACTIVE_MS + 1)
    }
    // The next press there is an act there again.
    clicks(frame)
    expect(both()).toEqual([true, false])
  })

  it('attack: a press there is not the last act once the pointer or the keys went to another page, where this window sees none', () => {
    for (const [what, goes] of [
      ['a click too quick to see', () => clicks(other, { quick: true })],
      ['the pointer', () => over(other)],
      ['the keys, by that page’s word', () => saysHere(other, true)],
    ] as const) {
      term.focus()
      clicks(frame)
      saysHere(frame, true)
      expect(both(), what).toEqual([true, false])
      vi.advanceTimersByTime(1000)
      goes()
      word.isActive = true
      // The first page only now follows its link.
      vi.advanceTimersByTime(500)
      expect(actedIn(frame), what).toBe(false)
      used()
      vi.advanceTimersByTime(ACTIVE_MS + 1)
    }
  })

  it('attack: the end of a key pressed here is none in the page under the pointer, in an engine that speaks of it anew', () => {
    const key = (type: 'keydown' | 'keyup') => {
      word.isActive = true
      term.dispatchEvent(new KeyboardEvent(type, { key: 'x', bubbles: true }))
    }
    term.focus()
    over(frame)
    key('keydown')
    vi.advanceTimersByTime(100)
    key('keyup')
    // Five seconds after the one, and not yet after the other.
    vi.advanceTimersByTime(ACTIVE_MS - 50)
    expect(both()).toEqual([false, false])
    // Nor where the key was used up before it went up.
    key('keydown')
    used()
    key('keyup')
    expect(both()).toEqual([false, false])
  })

  it.each(['mouse', 'touch'] as const)('attack: a page takes the keys after a press on core’s own control (%s), and the guard lets it', (kind) => {
    core(kind)
    over(frame)
    pageTakesFocus()
    expect([document.activeElement === frame, actedIn(frame)]).toEqual([true, false])
    // Nor when it had them, pressed a moment before.
    used()
    clicks(frame)
    used()
    core(kind)
    pageTakesFocus()
    over(frame)
    expect(actedIn(frame)).toBe(false)
  })

  it('attack: a page takes the keys from another in which the person clicks or types', () => {
    clicks(other)
    frame.focus()
    expect(both()).toEqual([false, true])
    used()
    vi.advanceTimersByTime(ACTIVE_MS + 1)
    other.focus()
    // Typing there, the pointer left over the one that takes the keys.
    over(frame)
    vi.advanceTimersByTime(ACTIVE_MS + 1)
    word.isActive = true
    frame.focus()
    window.dispatchEvent(new FocusEvent('blur'))
    vi.advanceTimersByTime(20)
    expect(actedIn(frame)).toBe(false)
  })

  it('attack: a page that says that it has the keys when it has not, in a browser that stays on its frame', () => {
    giveFrameFocus(frame)
    saysHere(frame, true)
    vi.advanceTimersByTime(ACTIVE_MS + 1)
    // Safari: the document stays on the first, whatever is pressed.
    clicks(other, { focus: false })
    saysHere(other, true)
    expect(document.activeElement).toBe(frame)
    expect(both()).toEqual([false, true])
    used()
    // Typing in the second, with the pointer back over the first, and also when the click there was too quick to see.
    for (const quick of [false, true]) {
      clicks(other, { focus: false, quick })
      used()
      over(frame)
      vi.advanceTimersByTime(ACTIVE_MS + 1)
      word.isActive = true
      expect(actedIn(frame), String(quick)).toBe(false)
      word.isActive = false
    }
  })

  it('one press is for one: a mark that comes after what was done for it is of the same press', () => {
    term.focus()
    clicks(frame, { quick: true })
    expect(actedIn(frame)).toBe(true)
    acts.spend()
    marks(frame)
    core()
    expect(actedIn(frame)).toBe(false)
  })

  it('with a finger nothing is sure but what the engine marks: this window sees no tap in a page', () => {
    off?.()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    off = guardFrameFocus()
    over(frame)
    clicks(frame, { quick: true })
    expect(actedIn(frame)).toBe(false)
    clicks(frame)
    expect(actedIn(frame)).toBe(true)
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

it('a press that crossed with the keys going to what stands in for a page not drawn yet gets them back, also once that page has them', () => {
  const pane = document.createElement('div')
  pane.tabIndex = -1
  const opened = document.createElement('iframe')
  frame.parentElement!.append(pane, opened)
  for (const drawn of [false, true]) {
    giveFrameFocus(frame)
    over(frame)
    giveStandInFocus(pane)
    expect([document.activeElement, hasKeys(frame)]).toEqual([pane, false])
    if (drawn) giveFrameFocus(opened)
    expect(crossed(opened, performance.now()), 'not the page they were taken from').toBe(false)
    expect(wentBack(frame)).toBe(true)
    expect(hasKeys(frame)).toBe(true)
    expect(crossed(frame, performance.now()), 'once').toBe(false)
  }
  // What stood in is drawn anew before the page is there: nothing has the keys meanwhile.
  giveFrameFocus(frame)
  giveStandInFocus(pane)
  pane.blur()
  pane.remove()
  giveFrameFocus(opened)
  expect(wentBack(frame)).toBe(true)
  frame.parentElement!.append(pane)
  // The person took them to the terminal before: the window's move from there is none from a page.
  giveFrameFocus(frame)
  giveFrameFocus(opened)
  term.focus()
  giveStandInFocus(pane)
  expect(crossed(frame, performance.now())).toBe(false)
})

it('a press that brought the keys back to its page by itself counts there, and the page is not given them once more', () => {
  const opened = document.createElement('iframe')
  frame.parentElement!.append(opened)
  giveFrameFocus(frame)
  over(frame)
  giveFrameFocus(opened)
  saysHere(frame, false)
  expect(crossed(frame, performance.now())).toBe(true)
  // Its word of them is right behind the press. The document stays on the other one until that one says that they left it.
  saysHere(frame, true)
  vi.advanceTimersByTime(50)
  expect(document.activeElement, 'given again, the row that was pressed would lose them').toBe(opened)
  expect(crossed(frame, performance.now()), 'what else the page says of the press').toBe(true)
  // They left it after all.
  saysHere(frame, false)
  vi.advanceTimersByTime(50)
  expect(document.activeElement).toBe(frame)

  // The person went on in this window meanwhile.
  giveFrameFocus(opened)
  over(frame)
  expect(crossed(frame, performance.now())).toBe(true)
  vi.advanceTimersByTime(10)
  term.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  term.focus()
  vi.advanceTimersByTime(50)
  expect(document.activeElement).toBe(term)
})

const key = (at: Element) => at.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
/** An open file as the window draws it: its pane, and its page in the layer over it. */
const file = (id: string) => {
  const box = document.createElement('div')
  box.className = 'file'
  box.dataset.file = id
  box.innerHTML = '<div class="fbody" tabindex="-1"></div>'
  const layer = document.createElement('div')
  layer.className = 'vframe'
  layer.dataset.file = id
  const page = document.createElement('iframe')
  layer.append(page)
  document.body.append(box, layer)
  return { body: box.firstElementChild as HTMLElement, page }
}

describe('what ends a press that crossed', () => {
  let opened: HTMLIFrameElement
  let pane: HTMLElement
  beforeEach(() => {
    ;({ body: pane, page: opened } = file('1'))
    giveFrameFocus(frame)
    over(frame)
  })
  const moves: [string, () => void][] = [['its pane', () => giveStandInFocus(pane)], ['its page', () => giveFrameFocus(opened)]]

  it.each(moves)('a key typed in this window since the keys went to %s is no press in the page they were taken from', (_to, move) => {
    move()
    term.focus()
    key(term)
    expect(wentBack(frame)).toBe(false)
    expect(document.activeElement).toBe(term)
  })

  it.each(moves)('nor is one typed where they went, %s, without another move', (_to, move) => {
    move()
    key(pane)
    expect(crossed(frame, performance.now())).toBe(false)
  })

  it('the person who went on in this window is not asked twice: the page’s next message takes nothing either', () => {
    giveStandInFocus(pane)
    expect(crossed(frame, performance.now())).toBe(true)
    vi.advanceTimersByTime(10)
    term.focus()
    key(term)
    vi.advanceTimersByTime(50)
    expect(wentBack(frame)).toBe(false)
    expect(document.activeElement).toBe(term)
  })

  it('keys typed in this window after the page had them back by itself are not its own', () => {
    giveFrameFocus(opened)
    expect(crossed(frame, performance.now())).toBe(true)
    saysHere(frame, true)
    vi.advanceTimersByTime(50)
    key(term)
    expect(crossed(frame, performance.now())).toBe(false)
  })

  it('a terminal that this window gave the keys meanwhile keeps them', () => {
    giveStandInFocus(pane)
    expect(crossed(frame, performance.now())).toBe(true)
    term.focus()
    vi.advanceTimersByTime(50)
    expect(document.activeElement).toBe(term)
    expect(crossed(frame, performance.now())).toBe(false)
  })

  it('so does a second file opened while the first is not drawn yet, and a press that crosses with that move counts anew', () => {
    const second = file('2')
    for (const to of [() => giveStandInFocus(second.body), () => giveFrameFocus(second.page)]) {
      giveFrameFocus(frame)
      giveStandInFocus(pane)
      expect(crossed(frame, performance.now())).toBe(true)
      to()
      const at = document.activeElement
      vi.advanceTimersByTime(50)
      expect(document.activeElement).toBe(at)
      expect(wentBack(frame)).toBe(true)
      expect(document.activeElement).toBe(frame)
    }
  })

  it.each([false, true])('the file’s own page, drawn meanwhile, does not: the press was the later wish (its pane drawn anew: %s)', (anew) => {
    giveStandInFocus(pane)
    expect(crossed(frame, performance.now())).toBe(true)
    if (anew) {
      pane.blur()
      pane.remove()
    }
    giveFrameFocus(opened)
    vi.advanceTimersByTime(50)
    expect(document.activeElement).toBe(frame)
  })

  it('a press that this window hears of on that very page’s frame ends nothing, one on another page’s does', () => {
    giveStandInFocus(pane)
    frame.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    expect(crossed(frame, performance.now())).toBe(true)
    opened.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    expect(crossed(frame, performance.now())).toBe(false)
  })

  it('a finger that went down in this window before the keys went, and is lifted after, ends it', () => {
    term.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))
    giveStandInFocus(pane)
    term.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }))
    expect(crossed(frame, performance.now())).toBe(false)
  })

  it('a button let go of over this window, pressed in the page, ends nothing', () => {
    term.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    term.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    giveStandInFocus(pane)
    pane.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    expect(crossed(frame, performance.now())).toBe(true)
  })

  it('a key let go of in this window, pressed in the page, ends nothing', () => {
    giveStandInFocus(pane)
    pane.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    expect(wentBack(frame)).toBe(true)
  })
})

it('a press in the page the keys came from still crossed when the opened one is given them again, by its window (Chrome)', () => {
  const tree = document.createElement('iframe')
  frame.parentElement!.append(tree)
  for (const f of [frame, tree]) Object.defineProperty(f, 'contentWindow', { value: { focus: () => f.focus() } })
  giveFrameFocus(tree)
  over(tree)
  giveFrameFocus(frame)
  giveFrameFocus(frame)
  expect(wentBack(tree)).toBe(true)
  expect([hasKeys(frame), hasKeys(tree)]).toEqual([false, true])
})

it('keys given to a page a second time, once its content is drawn, leave the next click where it was made', () => {
  const tree = document.createElement('iframe')
  frame.parentElement!.append(tree)
  giveFrameFocus(tree)
  over(tree)
  giveFrameFocus(frame)
  giveFrameFocus(frame)
  // A press in the tree that crossed with the first of them still gets the keys back.
  expect(wentBack(tree)).toBe(true)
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
  expect(wentBack(frame)).toBe(true)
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
      expect(wentBack(tree)).toBe(true)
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
