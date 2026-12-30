import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_MS, Acts } from './gesture.ts'

/** A browser: an act makes the window active, and a picker asked for uses that up. */
function browser(uses = true) {
  const at = { isActive: false, hasBeenActive: true }
  HTMLInputElement.prototype.showPicker = () => void (uses && (at.isActive = false))
  const acts = new Acts({ userActivation: at as UserActivation })
  let now = 0
  return {
    act: () => void (at.isActive = true),
    wait: (ms: number) => void (now += ms),
    end: () => void (at.isActive = false),
    /** The act a page's message belongs to. */
    message: (last = false) => acts.of(at.isActive, last, now),
    /** The page says at once that the person pressed; its message comes when they let go. */
    press: () => {
      at.isActive = true
      acts.pressed(now)
    },
    active: () => at.isActive,
    take: (asks = false) => acts.take(at.isActive, now, asks),
    spend: () => acts.spend(),
    came: () => acts.came(),
    /** The person presses one of core's own controls that goes to a plugin. */
    own: () => {
      at.isActive = true
      acts.own()
    },
  }
}

it('all that a page sends after one act is of that act; the next act is another', () => {
  const b = browser()
  expect(b.message()).toBeUndefined()
  b.act()
  expect([b.message(), b.message(), b.message()]).toEqual([1, 1, 1])
  b.came()
  // The page goes on: it is still the old one, and in a while none.
  expect(b.message()).toBe(1)
  b.act()
  expect([b.message(), b.message()]).toEqual([2, 2])
  b.came()
  b.wait(ACTIVE_MS + 1)
  expect(b.message()).toBeUndefined()
})

it('where nothing else needs the click, the next one is another at once', () => {
  const b = browser()
  b.act()
  expect([b.message(true), b.message(true)]).toEqual([1, 1])
  b.act()
  // The file of the first is open now, and the second one's message still on its way.
  b.came()
  expect([b.message(true), b.message(true)]).toEqual([2, 2])
})

it('what came of one click takes nothing from the next one, pressed and not let go of yet', () => {
  const b = browser()
  b.press()
  expect(b.message(true)).toBe(1)
  b.press()
  // The file of the first click opens now.
  b.came()
  expect(b.active()).toBe(true)
  expect(b.message(true)).toBe(2)
  b.came()
  // One press is still one act, and what came of it ends it.
  b.press()
  expect([b.message(), b.message()]).toEqual([3, 3])
  b.came()
  expect([b.active(), b.message()]).toEqual([false, 3])
})

it('what came of a press on core’s own control uses that press up, and no page’s that is newer', () => {
  const b = browser()
  // No page has had an act yet.
  b.own()
  b.came()
  expect([b.active(), b.message()]).toEqual([false, undefined])
  // A page's last press brought nothing there.
  b.press()
  b.own()
  b.came()
  expect(b.active()).toBe(false)
  // The person pressed in a page after it, and has not let go yet.
  b.own()
  b.press()
  b.came()
  expect(b.active()).toBe(true)
  // Once: what comes later of an older act takes nothing from a page.
  b.own()
  b.came()
  b.act()
  b.came()
  expect(b.active()).toBe(true)
})

it('typing banks nothing: all of it is one act until something came of it', () => {
  const b = browser()
  const typed = Array.from({ length: 20 }, () => {
    b.act()
    b.wait(100)
    return b.message()
  })
  expect(new Set(typed)).toEqual(new Set([1]))
  b.wait(ACTIVE_MS + 1)
  b.act()
  expect(b.message()).toBe(2)
})

it('where the browser’s word cannot be used up, the act stays the old one', () => {
  const b = browser(false)
  b.act()
  expect(b.message()).toBe(1)
  b.spend()
  expect(b.message()).toBe(1)
  b.end()
  b.spend()
  b.act()
  expect(b.message()).toBe(2)
})

it('an act is taken once for what this window does by itself, also when the browser’s word of it is gone by then', () => {
  const b = browser()
  expect(b.take()).toBe(false)
  b.act()
  b.message()
  // The system's dialog for files used it up.
  b.end()
  expect([b.take(), b.take()]).toEqual([true, false])
  b.act()
  expect([b.take(), b.take()]).toEqual([true, false])
  b.act()
  b.message()
  b.end()
  b.wait(ACTIVE_MS + 1)
  expect(b.take()).toBe(false)
})

it('an act taken for what asks the browser itself is still taken once, and used up when that is done', () => {
  const b = browser()
  b.act()
  expect([b.take(true), b.active(), b.take(true)]).toEqual([true, true, false])
  b.spend()
  expect(b.active()).toBe(false)
  b.act()
  expect(b.take(true)).toBe(true)
})

it('something may still come of an act: of core’s own control while the browser speaks of it, of one in a page for two seconds', () => {
  let now = 0
  const at = { isActive: true, hasBeenActive: true }
  const acts = new Acts({ userActivation: at })
  expect(acts.waits(now)).toBe(false)
  acts.of(true, false, now)
  expect([acts.waits(now), acts.waits(now + 2000), acts.waits(now + 2001)]).toEqual([true, true, false])
  acts.came()
  now = 10_000
  acts.own(now)
  expect([acts.waits(now + ACTIVE_MS), acts.waits(now + ACTIVE_MS + 1)]).toEqual([true, false])
  acts.came()
  expect(acts.waits(now)).toBe(false)
  // Pressed, and nothing sent for it yet.
  acts.pressed(now)
  expect(acts.waits(now)).toBe(false)
})

/** By the clock itself: what is used up later is so by a timer. */
function clock() {
  vi.useFakeTimers()
  const at = { isActive: false, hasBeenActive: true }
  HTMLInputElement.prototype.showPicker = () => void (at.isActive = false)
  const acts = new Acts({ userActivation: at as UserActivation })
  return { acts, act: () => void (at.isActive = true), active: () => at.isActive, follow: () => acts.follow(at.isActive), wait: (ms: number) => vi.advanceTimersByTime(ms) }
}
const has = () => true

describe('a link followed in a page', () => {
  afterEach(() => void vi.useRealTimers())
  it('needs an act made there: not the one that gave the page the keys, nor an older one in another page', () => {
    const b = clock()
    b.act()
    b.acts.gave(true, has)
    expect([b.follow(), b.follow()]).toEqual([false, false])
    b.act()
    expect([b.follow(), b.follow()], 'the first click there, right after').toEqual([true, false])
    // A press in one page that nothing came of, and the window goes to another one.
    b.act()
    b.acts.pressed()
    b.acts.gave(true, has)
    expect(b.follow()).toBe(false)
  })

  it('where the act is still of use, it is left for a moment, and no page follows a link meanwhile, whatever it counted', () => {
    const b = clock()
    b.act()
    b.acts.gave(false, has)
    expect([b.follow(), b.active()]).toEqual([false, true])
    b.acts.pressed()
    b.wait(1100)
    expect([b.active(), b.follow()]).toEqual([false, false])
    b.act()
    expect(b.follow()).toBe(true)
  })

  it('the act of a plugin’s button is left for what its backend opens', () => {
    const b = clock()
    b.act()
    b.acts.own()
    b.acts.gave(true, has)
    b.wait(1000)
    expect([b.active(), b.follow()]).toEqual([true, false])
    b.acts.came()
    b.act()
    expect(b.follow()).toBe(true)
  })

  it('nor is what the person does elsewhere by then used up', () => {
    const b = clock()
    b.act()
    b.acts.gave(false, () => false)
    b.wait(2000)
    expect(b.active()).toBe(true)
    b.wait(ACTIVE_MS)
    b.act()
    expect(b.follow()).toBe(true)
  })

  it('a press that crossed with the keys on their way counts in the page they go back to', () => {
    const b = clock()
    b.act()
    b.acts.pressed()
    b.acts.gave(false, has)
    b.acts.gaveBack()
    expect(b.follow()).toBe(true)
  })

  it('is refused for an act that the page asked for a link in the browser with, and the other way round', () => {
    const b = clock()
    b.act()
    expect(b.acts.opens(true).good).toBe(true)
    expect(b.follow()).toBe(false)
    b.acts.came()
    b.act()
    expect(b.follow()).toBe(true)
    b.act()
    // The desktop app's doors need the browser's word, which stays for them.
    expect(b.acts.follow(true, true)).toBe(true)
    expect(b.acts.opens(b.active()).good).toBe(false)
    b.acts.spend()
    // Nothing came of an ask: the clicks after it are not refused for ever.
    b.act()
    b.acts.opens(true)
    b.wait(2100)
    expect(b.follow()).toBe(true)
  })

  it('is not refused for a message to the backend, which may go with every key', () => {
    const b = clock()
    b.act()
    b.acts.of(true)
    expect(b.follow()).toBe(true)
  })
})
