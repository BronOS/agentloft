import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Menu, MenuItem } from './menu.tsx'

afterEach(cleanup)

// happy-dom has no popover API: a stand-in that keeps the open state, fires `toggle` and answers `:popover-open`.
const saved = { show: HTMLElement.prototype.showPopover, hide: HTMLElement.prototype.hidePopover, toggle: HTMLElement.prototype.togglePopover, matches: Element.prototype.matches }
const fire = (el: HTMLElement, state: 'open' | 'closed') => el.dispatchEvent(Object.assign(new Event('toggle'), { newState: state }))
beforeAll(() => {
  const open = new WeakSet<Element>()
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    if (open.has(this)) return
    open.add(this)
    fire(this, 'open')
  }
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    if (!open.delete(this)) return
    fire(this, 'closed')
  }
  HTMLElement.prototype.togglePopover = function (this: HTMLElement) {
    if (open.has(this)) this.hidePopover()
    else this.showPopover()
    return open.has(this)
  }
  Element.prototype.matches = function (this: Element, sel: string) {
    return sel === ':popover-open' ? open.has(this) : saved.matches.call(this, sel)
  } as typeof Element.prototype.matches
})
afterAll(() => {
  Object.assign(HTMLElement.prototype, { showPopover: saved.show, hidePopover: saved.hide, togglePopover: saved.toggle })
  Element.prototype.matches = saved.matches
})

function menu() {
  render(
    <Menu label="Projects" trigger={(t) => <button type="button" {...t}>Project</button>}>
      <MenuItem onSelect={() => {}}>harbor</MenuItem>
    </Menu>,
  )
  const trigger = screen.getByRole('button', { name: 'Project' })
  const list = document.querySelector<HTMLElement>('[role=menu]')!
  return { trigger, list, isOpen: () => list.matches(':popover-open') }
}

/** A press and release on the trigger, as the browser runs them: with a menu open, the release light-dismisses it
 * (the trigger is outside it), and then the click fires. */
function press(trigger: HTMLElement, list: HTMLElement) {
  fireEvent.pointerDown(trigger)
  if (list.matches(':popover-open')) list.hidePopover()
  fireEvent.pointerUp(trigger)
  fireEvent.click(trigger, { detail: 1 })
}

describe('a menu’s trigger', () => {
  it('opens it on the first click and closes it on the second', { timeout: 2000 }, () => {
    const m = menu()
    act(() => press(m.trigger, m.list))
    expect(m.isOpen()).toBe(true)
    act(() => press(m.trigger, m.list))
    expect(m.isOpen(), 'the second click closes it, not opens it again').toBe(false)
    act(() => press(m.trigger, m.list))
    expect(m.isOpen(), 'and a third opens it again').toBe(true)
  })

  it('Enter or Space on the trigger toggles it too', { timeout: 2000 }, () => {
    const m = menu()
    // A keyboard click: no press first, detail 0.
    act(() => void fireEvent.click(m.trigger, { detail: 0 }))
    expect(m.isOpen()).toBe(true)
    act(() => void fireEvent.click(m.trigger, { detail: 0 }))
    expect(m.isOpen()).toBe(false)
  })

  it('a press that did not end in a click on it does not stop the keys from opening it later', { timeout: 2000 }, () => {
    const m = menu()
    act(() => press(m.trigger, m.list))
    // Pressed while open, released elsewhere: the menu closes by light dismiss, and no click comes.
    act(() => {
      fireEvent.pointerDown(m.trigger)
      m.list.hidePopover()
    })
    act(() => void fireEvent.click(m.trigger, { detail: 0 }))
    expect(m.isOpen()).toBe(true)
  })

  it('Esc closes it and gives the focus back to the trigger', { timeout: 2000 }, () => {
    const m = menu()
    act(() => void fireEvent.keyDown(m.trigger, { key: 'ArrowDown' }))
    expect(m.isOpen()).toBe(true)
    act(() => void fireEvent.keyDown(m.list, { key: 'Escape' }))
    expect(m.isOpen()).toBe(false)
    expect(document.activeElement).toBe(m.trigger)
  })
})
