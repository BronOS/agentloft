// What the page can say about itself, for runs where nobody looks at the window: the state report written in test
// mode, and a synthetic typing run that exercises the latency instrumentation end to end. Synthetic keys are
// untrusted DOM events: they skip the keyboard, the window server, AppKit and WebKit's input path, so their numbers
// measure less than real keys and never stand in for the driver's.

import type { Terminal } from '@xterm/xterm'

export type PageState = {
  at: string
  origin: string
  secureContext: boolean
  userAgent: string
  devicePixelRatio: number
  /** The page's layout size in CSS pixels, to compare with the window's. */
  inner: [number, number]
  renderer: string
  webgl2: boolean
  /** Smallest non-zero step of `performance.now()`, in ms: the latency numbers' resolution. */
  timerStepMs: number
  /** `event.timeStamp - performance.now()` for an event made now: near 0 when both share the page's clock. */
  timeStampSkewMs: number
  /** A hidden or unfocused window gets throttled timers and frames: a latency run needs both true. */
  visible: boolean
  focused: boolean
  term: { cols: number; rows: number; fontSize: number; lines: string[]; cursor: [number, number] }
  errors: string[]
  extra: Record<string, unknown>
}

export const errors: string[] = []
window.addEventListener('error', (e) => errors.push(String(e.error ?? e.message)))
window.addEventListener('unhandledrejection', (e) => errors.push(`unhandled: ${String(e.reason)}`))

function timerStep(): number {
  let step = Infinity
  let last = performance.now()
  for (let i = 0; i < 100_000 && step > 0.001; i++) {
    const now = performance.now()
    if (now > last) {
      step = Math.min(step, now - last)
      last = now
    }
  }
  return Number(step.toFixed(4))
}

function webgl2(): boolean {
  try {
    return !!document.createElement('canvas').getContext('webgl2')
  } catch {
    return false
  }
}

const step = timerStep()
const hasWebgl2 = webgl2()

export function pageState(term: Terminal, renderer: string, extra: Record<string, unknown>): PageState {
  const buf = term.buffer.active
  const lines: string[] = []
  for (let y = 0; y < term.rows; y++) lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return {
    at: new Date().toISOString(),
    origin: location.origin,
    secureContext: window.isSecureContext,
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio,
    inner: [window.innerWidth, window.innerHeight],
    renderer,
    webgl2: hasWebgl2,
    timerStepMs: step,
    timeStampSkewMs: Number((new Event('probe').timeStamp - performance.now()).toFixed(3)),
    visible: document.visibilityState === 'visible',
    focused: document.hasFocus(),
    term: { cols: term.cols, rows: term.rows, fontSize: term.options.fontSize ?? 0, lines, cursor: [buf.cursorX, buf.cursorY] },
    errors: [...errors],
    extra,
  }
}

/** Types `count` synthetic keys at `perSecond` into xterm.js's input, a newline every 64 keys, like the driver. */
export async function syntheticTyping(term: Terminal, count: number, perSecond: number): Promise<void> {
  const target = term.textarea
  if (!target) throw new Error('the terminal has no input element')
  const letters = 'abcdefghijklmnopqrstuvwxyz'
  for (let i = 0; i < count; i++) {
    const enter = (i + 1) % 64 === 0
    const key = enter ? 'Enter' : letters[i % letters.length]!
    const init: KeyboardEventInit = {
      key,
      code: enter ? 'Enter' : `Key${key.toUpperCase()}`,
      keyCode: enter ? 13 : key.toUpperCase().charCodeAt(0),
      bubbles: true,
      cancelable: true,
    }
    target.dispatchEvent(new KeyboardEvent('keydown', init))
    target.dispatchEvent(new KeyboardEvent('keyup', init))
    await new Promise((r) => setTimeout(r, 1000 / perSecond))
  }
}

const ESC = '\x1b['
/** Output that shows what a glance at a snapshot should check: colours, attributes, and wide characters lined up
 * against an ASCII ruler (each `|` must sit in the same column as the ruler's). */
export function visualFixture(): string {
  const basic = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `${ESC}4${i}m  ${ESC}0m`).join('')
  const bright = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `${ESC}10${i}m  ${ESC}0m`).join('')
  const ramp = Array.from({ length: 24 }, (_, i) => `${ESC}48;5;${232 + i}m ${ESC}0m`).join('')
  const truecolor = Array.from({ length: 24 }, (_, i) => `${ESC}48;2;${i * 11};${100 + i * 6};${255 - i * 10}m ${ESC}0m`).join('')
  const attrs = `${ESC}1mbold${ESC}0m ${ESC}2mdim${ESC}0m ${ESC}3mitalic${ESC}0m ${ESC}4munderline${ESC}0m ${ESC}7minverse${ESC}0m ${ESC}9mstrike${ESC}0m`
  return [
    'self-test: colours, attributes, widths',
    `16 colours  ${basic} ${bright}`,
    `256 / true  ${ramp} ${truecolor}`,
    `attributes  ${attrs}`,
    'ruler       0123456789|',
    'CJK         漢字かな한국|',
    'emoji       👍🎉🚀❤️🧪|',
    'flag, ZWJ   🇺🇦👨‍👩‍👧ab|',
    'box         ┌──┬──┐ab|',
    '            └──┴──┘ab|',
    '',
  ].join('\r\n')
}

/** Test mode: every keyboard, composition and input event the terminal's textarea sees, in order. */
export function traceInput(textarea: HTMLTextAreaElement): Record<string, unknown>[] {
  const trace: Record<string, unknown>[] = []
  const types = ['keydown', 'keypress', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input']
  for (const type of types) {
    textarea.addEventListener(
      type,
      (e) => {
        const k = e as KeyboardEvent & InputEvent & CompositionEvent
        trace.push({
          t: Math.round(performance.now() * 10) / 10,
          type,
          key: k.key,
          code: k.code,
          keyCode: k.keyCode,
          charCode: k.charCode,
          repeat: k.repeat,
          alt: k.altKey,
          data: k.data,
          inputType: k.inputType,
          isComposing: k.isComposing,
          value: textarea.value,
        })
      },
      true,
    )
  }
  return trace
}
