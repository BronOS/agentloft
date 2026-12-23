// The last mouse press in each window, as main sees it before the page does. A press inside a plugin's frame from
// another origin never reaches the window's own page; and in some windows (offscreen ones, for a start) the page sees
// no pointer come over the frame either. So the page asks here whether the person pressed inside the frame that just
// took the focus: that was the person's move, not the frame's own.

/** How long after a press it still explains a move of the focus. */
export const PRESS_MS = 500

interface Press {
  at: number
  x: number
  y: number
}

interface MouseSource {
  on(event: 'before-mouse-event', listener: (event: unknown, mouse: { type: string; globalX?: number; globalY?: number }) => void): unknown
}

const last = new WeakMap<object, Press>()

/** Keep the last press of a window's contents. `origin`: where its contents start on the screen. An event's own `x`
 * and `y` are the frame's it went to, a plugin's included; its screen point less the origin is the window's. `as`: the
 * window's contents, when these are a page of the Browser inside it. */
export function watchPresses(wc: MouseSource, origin: () => { x: number; y: number }, now: () => number = Date.now, as: object = wc): void {
  wc.on('before-mouse-event', (_e, m) => {
    if (m.type !== 'mouseDown' || m.globalX === undefined || m.globalY === undefined) return
    const o = origin()
    last.set(as, { at: now(), x: m.globalX - o.x, y: m.globalY - o.y })
  })
}

/** The window's last press, in its page's own pixels (main's are the window's, before the page's zoom), if recent. */
export function lastPress(wc: { getZoomFactor(): number }, now: number = Date.now()): { x: number; y: number } | null {
  const p = last.get(wc)
  if (!p || now - p.at > PRESS_MS) return null
  const z = wc.getZoomFactor() || 1
  return { x: p.x / z, y: p.y / z }
}
