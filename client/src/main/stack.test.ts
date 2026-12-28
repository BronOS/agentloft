import type { Opener, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Overlay } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { EMPTY, act, hide, onLayout, outOfSight, overlayId, pageOfId, placementOf, pressEntry, pressKey, roomOfId, sizeOf, type Stack } from './stack.ts'

const ME = 7
const me = (opened: number[] = []) => ({ connection: ME, opened: new Set(opened) })
const ov = (terminal: number, opener: Opener = { kind: 'client', connection: ME }, size?: number): Overlay =>
  size === undefined ? { terminal, opener } : { terminal, opener, size }
const other: Opener = { kind: 'client', connection: 99 }
const agent: Opener = { kind: 'agent', terminal: 3 }
const none = () => false
const tab = (terminal: number) => ({ terminal }) as TabInfo
const sixNeeds = (t: TabInfo) => t.terminal === 6

describe('an overlay’s id', () => {
  it('names one overlay of one kind, up to the last id there is', () => {
    const opener: Opener = { kind: 'shell' }
    const last = 2 ** 32 - 1
    const ids = [1, last].flatMap((n): Overlay[] => [{ terminal: n, opener }, { placement: n, opener }, { page: n, opener }, { room: n, opener }, { file: n, opener }]).map(overlayId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.map(placementOf)).toEqual([null, 1, null, null, null, null, last, null, null, null])
    expect(ids.map(pageOfId)).toEqual([null, null, 1, null, null, null, null, last, null, null])
    expect(ids.map(roomOfId)).toEqual([null, null, null, 1, null, null, null, null, last, null])
  })
})

describe('the overlay key', () => {
  it('opens the quick terminal, hides the stack, shows it again', () => {
    expect(pressKey(EMPTY)).toBe('openQuick')
    expect(pressKey({ shown: true, top: 5, keys: true })).toBe('hide')
    expect(pressKey({ shown: false, top: 5, keys: false })).toBe('show')
    // Showing again is a person's act: the top one gets the keys.
    expect(act({ shown: false, top: 5, keys: false })).toEqual({ shown: true, top: 5, keys: true })
    expect(hide({ shown: true, top: 5, keys: true })).toEqual({ shown: false, top: 5, keys: false })
  })

  it('an entry’s key opens it, raises it, or hides it when it is on top', () => {
    const s: Stack = { shown: true, top: 5, keys: true }
    expect(pressEntry(s, null)).toBe('open')
    expect(pressEntry(s, 4)).toBe('raise')
    expect(pressEntry(s, 5)).toBe('hide')
    expect(pressEntry({ ...s, shown: false }, 5)).toBe('raise')
  })
})

describe('the stack follows the daemon', () => {
  it('one opened here is shown with the keys', () => {
    expect(onLayout(EMPTY, [], [ov(5)], me(), null)).toEqual({ shown: true, top: 5, keys: true })
    // Known by the terminal this window opened, whatever the opener says.
    expect(onLayout(EMPTY, [], [ov(5, other)], me([5]), null)).toEqual({ shown: true, top: 5, keys: true })
  })

  it('an agent’s or a program’s overlay pops up without the keys', () => {
    const typing: Stack = { shown: false, top: null, keys: false }
    expect(onLayout(typing, [], [ov(5, agent)], me(), null)).toEqual({ shown: true, top: 5, keys: false })
    expect(onLayout(typing, [], [ov(5, { kind: 'shell' })], me(), null)).toEqual({ shown: true, top: 5, keys: false })
    // Over another overlay that had the keys: the new one shows, the keys are nobody's until a click.
    const over: Stack = { shown: true, top: 4, keys: true }
    expect(onLayout(over, [ov(4)], [ov(4), ov(5, agent)], me(), null)).toEqual({ shown: true, top: 5, keys: false })
  })

  it('another window’s overlay only shows in the mark', () => {
    expect(onLayout(EMPTY, [], [ov(5, other)], me(), null)).toEqual({ shown: false, top: 5, keys: false })
    const hidden: Stack = { shown: false, top: 4, keys: false }
    expect(onLayout(hidden, [ov(4)], [ov(4), ov(5, other)], me(), null)).toEqual({ shown: false, top: 5, keys: false })
  })

  it('closed here or by itself, the revealed one gets the keys', () => {
    const s: Stack = { shown: true, top: 5, keys: true }
    for (const ended of ['here', 'itself'] as const) {
      expect(onLayout(s, [ov(4), ov(5)], [ov(4)], me(), ended)).toEqual({ shown: true, top: 4, keys: true })
    }
    // The last one gone: nothing left.
    expect(onLayout(s, [ov(5)], [], me(), 'here')).toEqual(EMPTY)
  })

  it('closed elsewhere turns the keys off', () => {
    const s: Stack = { shown: true, top: 5, keys: true }
    expect(onLayout(s, [ov(4), ov(5)], [ov(4)], me(), 'elsewhere')).toEqual({ shown: true, top: 4, keys: false })
    // Keys this window did not have there are not given by a close either.
    const keyless: Stack = { shown: true, top: 5, keys: false }
    expect(onLayout(keyless, [ov(4), ov(5)], [ov(4)], me(), 'itself')).toEqual({ shown: true, top: 4, keys: false })
    // A hidden stack stays hidden.
    const away: Stack = { shown: false, top: 5, keys: false }
    expect(onLayout(away, [ov(4), ov(5)], [ov(4)], me(), 'here')).toEqual({ shown: false, top: 4, keys: false })
  })

  it('a change below the top leaves this window alone', () => {
    const s: Stack = { shown: true, top: 5, keys: true }
    expect(onLayout(s, [ov(3), ov(4), ov(5)], [ov(3), ov(5)], me(), 'elsewhere')).toBe(s)
  })

  it('one raised from below by someone shows without the keys', () => {
    const s: Stack = { shown: true, top: 5, keys: true }
    expect(onLayout(s, [ov(4), ov(5)], [ov(5), ov(4)], me(), null)).toEqual({ shown: true, top: 4, keys: false })
  })

  it('one this window raised (its entry’s key) is shown with the keys, even from a hidden stack', () => {
    const s: Stack = { shown: false, top: 5, keys: false }
    expect(onLayout(s, [ov(4), ov(5)], [ov(5), ov(4)], me([4]), null)).toEqual({ shown: true, top: 4, keys: true })
  })
})

describe('sizes and the mark', () => {
  it('sizes are the opener’s or the setting’s, 40 to 100', () => {
    expect(sizeOf({}, 90)).toBe(90)
    expect(sizeOf({ size: 60 }, 90)).toBe(60)
    expect(sizeOf({ size: 40 }, 90)).toBe(40)
    expect(sizeOf({ size: 100 }, 60)).toBe(100)
    expect(sizeOf({ size: 20 }, 90)).toBe(40)
    expect(sizeOf({ size: 120 }, 90)).toBe(100)
  })

  it('the mark counts what is out of sight, with ▲ only for one that needs the person', () => {
    const tabs = new Map([4, 5, 6].map((t) => [t, tab(t)]))
    const overlays = [ov(4), ov(5), ov(6)]
    expect(outOfSight({ shown: false, top: 6, keys: false }, overlays, tabs, none)).toEqual({ count: 3, needs: false })
    // Shown, the stack is in sight: its header says how many are under the top one, and the mark goes.
    expect(outOfSight({ shown: true, top: 6, keys: true }, overlays, tabs, none)).toEqual({ count: 0, needs: false })
    expect(outOfSight({ shown: true, top: 6, keys: true }, overlays, tabs, sixNeeds)).toEqual({ count: 0, needs: false })
    expect(outOfSight({ shown: false, top: 6, keys: false }, overlays, tabs, sixNeeds)).toEqual({ count: 3, needs: true })
    expect(outOfSight(EMPTY, [], tabs, none)).toEqual({ count: 0, needs: false })
  })
})
