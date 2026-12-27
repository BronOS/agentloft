import { describe, expect, it } from 'vitest'
import { createFocus, wentOn } from './focus.ts'

describe('focus', () => {
  it('a close elsewhere turns the keys off', () => {
    const focus = createFocus()
    const changes: (number | null)[] = []
    focus.onChange(() => changes.push(focus.terminal))

    focus.take(1)
    // Another window closed tab 1, or its opener did: the keys go nowhere, not to the next tab.
    focus.ended(1, 2, true)
    expect(focus.terminal).toBeNull()
    // They stay off while other tabs come and go, until a person's act here.
    focus.ended(2, 3, false)
    expect(focus.terminal).toBeNull()
    focus.take(3)
    expect(focus.terminal).toBe(3)

    // A tab stopped without an exit is a close from elsewhere too.
    focus.ended(3, 4, null)
    expect(focus.terminal).toBeNull()

    // A close asked here and refused changes nothing: the keys stay, and a later close elsewhere still turns them off.
    focus.take(4)
    const before = changes.length
    const undo = focus.closing(4)
    undo()
    expect(focus.terminal).toBe(4)
    expect(changes.length).toBe(before)
    focus.ended(4, 5, true)
    expect(focus.terminal).toBeNull()
    expect(changes).toEqual([1, null, 3, null, 4, null])
  })

  it('a close from here, or a program that ended by itself, gives the keys to the next', () => {
    const focus = createFocus()
    focus.take(1)
    focus.closing(1)
    focus.ended(1, 2, true)
    expect(focus.terminal).toBe(2)
    focus.ended(2, 3, false)
    expect(focus.terminal).toBe(3)
    focus.ended(3, null, false)
    expect(focus.terminal).toBeNull()
  })

  it('a tab that did not hold the keys ends without moving them', () => {
    const focus = createFocus()
    focus.take(1)
    focus.closing(2)
    focus.ended(2, 3, true)
    focus.ended(4, 5, false)
    expect(focus.terminal).toBe(1)
    focus.off()
    expect(focus.terminal).toBeNull()
  })
})

const to = (id: string) => document.getElementById(id)!.focus()
/** Buttons `a` and `b`, a dialog's `yes`, with `from` focused as the person acts. */
function acting(from: string) {
  document.body.innerHTML = '<button id="a"></button><button id="b"></button><dialog open><button id="yes"></button></dialog>'
  to(from)
  return wentOn()
}

describe('wentOn', () => {
  it('the person who went on to another control keeps it; one who stayed, or whose control went away, did not', () => {
    const went = acting('a')
    expect(went()).toBe(false)
    to('b')
    expect(went()).toBe(true)
    document.getElementById('b')!.remove()
    expect(went()).toBe(false)
  })

  it('a dialog that gives the focus back as it closes is nobody going on', () => {
    const went = acting('yes')
    to('a')
    expect(went()).toBe(false)
  })
})
