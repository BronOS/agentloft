// A window for the page module: a parent that records what the page posts, a real MessageChannel for the port, and
// key and message events to dispatch by hand.

import { createView, type Env, type KeyEventLike, type PortLike } from '../../view/src/channel.ts'
import type { KeyLike } from '../../view/src/keys.ts'

export const NONCE = 'n0nce'
export const THEME = {
  name: 'hearth',
  scheme: 'dark' as const,
  colors: { accent: '#123456', fg: '#eeeeee' },
  mono: { family: 'JetBrains Mono', size: 13 },
}
export const INIT = {
  t: 'init',
  host: 'tab',
  width: 640,
  height: 480,
  // What the window passes on: the daemon's `From` from `view.attach`.
  from: { principal: { kind: 'owner' }, client: 7, project: 'p_one' },
  params: { file: 'a.txt' },
  theme: THEME,
  keys: {
    app: [{ code: 'KeyP', ctrl: true, alt: false, shift: true, meta: false }],
    declared: [{ code: 'KeyS', ctrl: true, alt: false, shift: false, meta: false }],
  },
  backend: 'up',
  blob: '/v/ticket/blob',
}

export interface Fetched {
  url: string
  init: { method: string; body: ArrayBuffer; headers?: unknown }
}

export function harness(hash = `#al=${NONCE}.hearth.dark`) {
  const parentPosts: unknown[] = []
  const parent = { postMessage: (m: unknown) => void parentPosts.push(m) }
  let onMessage: ((e: { source: unknown; data: unknown; ports: readonly PortLike[] }) => void) | null = null
  let onKey: ((e: KeyLike & KeyEventLike) => void) | null = null
  let onLeave: (() => void) | null = null
  let onKeys: ((here: boolean) => void) | null = null
  let onPress: ((picks: boolean) => void) | null = null
  let onDrag: (() => boolean) | null = null
  let onHeight: ((px: number) => void) | null = null
  const ownFrame = { nested: true }
  let active = false
  let withKeys = false
  const attrs: Record<string, string> = {}
  const props: Record<string, string> = {}
  const fetched: Fetched[] = []
  let answer: unknown = { id: 'b1', size: 3, type: 'image/png' }
  const env: Env = {
    hash,
    parent,
    root: { setAttribute: (n, v) => void (attrs[n] = v), style: { setProperty: (n, v) => void (props[n] = v) } },
    fetch: async (url, init) => {
      fetched.push({ url, init })
      return { ok: true, status: 200, json: async () => answer }
    },
    onWindowMessage: (l) => void (onMessage = l),
    onKeyDown: (l) => void (onKey = l),
    watchContentHeight: (l) => void (onHeight = l),
    isOwnFrame: (source) => source === ownFrame,
    hasGesture: () => active,
    onPress: (l) => void (onPress = l),
    onDrag: (l) => void (onDrag = l),
    onLeave: (l) => void (onLeave = l),
    onKeys: (l) => void (onKeys = l),
    hasKeys: () => withKeys,
  }
  const view = createView(env)
  const channel = new MessageChannel()
  // A failed test that never closes its ports must not keep the runner alive (setting onmessage refs a port again).
  const unref = () => {
    ;(channel.port1 as unknown as { unref(): void }).unref()
    ;(channel.port2 as unknown as { unref(): void }).unref()
  }
  /** What the page sent on the port, in order. */
  const fromPage: Record<string, unknown>[] = []
  const waiting: ((m: Record<string, unknown>) => void)[] = []
  channel.port1.onmessage = (e) => {
    const m = e.data as Record<string, unknown>
    const w = waiting.shift()
    if (w) w(m)
    else fromPage.push(m)
  }
  return {
    view,
    parentPosts,
    attrs,
    props,
    fetched,
    setAnswer: (a: unknown) => void (answer = a),
    /** The parent hands the port over, as the window does after `al-ready`. */
    givePort(nonce = NONCE, source: unknown = parent) {
      onMessage!({ source, data: { type: 'al-port', nonce }, ports: [channel.port2 as unknown as PortLike] })
      unref()
    },
    /** The page's own nested frame (a mail's original), as a message's source. */
    ownFrame,
    /** Whether a click of the person's is active in the page (or a frame inside it). */
    gesture(on: boolean) {
      active = on
    },
    /** The keys come to the page, or go. */
    keys(here: boolean) {
      withKeys = here
      onKeys!(here)
    },
    /** The person presses something in the page, or, `picks`, what opens the system's dialog for files. */
    press: (picks = false) => onPress!(picks),
    /** Files from outside are held over the page; whether somebody takes them. */
    drag: () => onDrag!(),
    /** The keys leave the page, or it is hidden or goes. */
    leave() {
      onLeave!()
    },
    /** Whether the page asked to watch its content's height. */
    watchingHeight: () => onHeight !== null,
    /** The content's height changed, as the window's ResizeObserver would report it. */
    contentHeight(px: number) {
      onHeight!(px)
    },
    windowMessage(source: unknown, data: unknown) {
      onMessage!({ source, data, ports: [] })
    },
    /** Sends a message to the page on the port. */
    send(m: unknown) {
      channel.port1.postMessage(m)
    },
    /** The next message the page sends on the port. */
    next(): Promise<Record<string, unknown>> {
      const m = fromPage.shift()
      if (m) return Promise.resolve(m)
      return new Promise((r) => waiting.push(r))
    },
    /** Messages the page has sent and nobody took yet. */
    pending: () => fromPage.length,
    key(e: Partial<KeyLike> & { code: string }) {
      const event = {
        key: '',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        prevented: false,
        preventDefault() {
          event.prevented = true
        },
        stopPropagation() {},
        ...e,
      }
      onKey!(event)
      return event
    },
    close() {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

/** Lets queued port messages arrive. */
export const settle = () => new Promise<void>((r) => setTimeout(r, 0))
