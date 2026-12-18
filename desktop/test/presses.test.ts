import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lastPress, PRESS_MS, watchPresses } from '../src/main/presses.ts'

/** A window's contents: the mouse events main sees before the page does, and its zoom. */
function contents(zoom = 1) {
  let on: ((e: unknown, m: { type: string; x: number; y: number; globalX: number; globalY: number }) => void) | null = null
  const wc = {
    on: (_name: 'before-mouse-event', l: typeof on) => void (on = l),
    getZoomFactor: () => zoom,
  }
  // `x`, `y`: the frame's own, as for a press inside a plugin's frame; `globalX`, `globalY`: on the screen.
  return { wc, mouse: (type: string, x: number, y: number) => on!({}, { type, x: 7, y: 7, globalX: x + 100, globalY: y + 50 }) }
}

test('the last press in a window, in the page’s own pixels, for a moment only', { timeout: 2000 }, () => {
  let now = 1000
  const { wc, mouse } = contents(1.25)
  // The window's contents start at (100, 50) on the screen.
  watchPresses(wc, () => ({ x: 100, y: 50 }), () => now)
  assert.equal(lastPress(wc, now), null, 'none yet')
  mouse('mouseMove', 10, 10)
  assert.equal(lastPress(wc, now), null, 'a move is no press')
  mouse('mouseDown', 500, 250)
  assert.deepEqual(lastPress(wc, now), { x: 400, y: 200 })
  mouse('mouseUp', 0, 0)
  assert.deepEqual(lastPress(wc, now + PRESS_MS), { x: 400, y: 200 })
  assert.equal(lastPress(wc, now + PRESS_MS + 1), null, 'too long ago')
  // Another window's press is not this one's.
  now = 5000
  const other = contents()
  watchPresses(other.wc, () => ({ x: 100, y: 50 }), () => now)
  other.mouse('mouseDown', 1, 1)
  assert.equal(lastPress(wc, now), null)
})
