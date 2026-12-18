// A diagnostic for keys that never act (macOS CI only, so far): every page of a watched context records its key,
// input and focus events, and a failed test attaches each page's record (`keylog-<n>.json`, in the report and the
// trace). Nothing is recorded outside the page, and nothing changes what the page does: the listeners only read.
//
// Each line: `t` (ms since the page loaded), the event `type`, its `key`/`code`/modifiers or input `data`, the `target`
// and `active` element (a short description), `hasFocus` (document.hasFocus()), and `phase`: `capture` at the window
// before any page listener, `bubble` at the window after all of them (missing: something stopped it; `prevented`:
// something cancelled it).

// The page side's helpers stay inside it: it is sent to the page as source text.
/* eslint-disable unicorn/consistent-function-scoping */

import type { BrowserContext, Page, TestInfo, TestType } from '@playwright/test'

/** The page side: installed before any of the page's scripts, so its capture listeners run first. It is sent to the page
 * as its source text, so everything it uses is inside it. */
function record(): void {
  const w = window as Window & { agentloftKeys?: unknown[] }
  if (w.agentloftKeys) return
  const log: unknown[] = []
  w.agentloftKeys = log
  const MAX = 600
  const t = () => Math.round(performance.now())
  const desc = (el: EventTarget | null): string => {
    if (el === null) return 'null'
    if (el === window) return 'window'
    if (el === document) return 'document'
    if (!(el instanceof Element)) return String(el)
    let s = el.tagName.toLowerCase()
    if (el.id) s += `#${el.id}`
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : []
    if (cls.length) s += `.${cls.join('.')}`
    const name = el.getAttribute('aria-label') ?? el.getAttribute('role')
    if (name) s += `[${name.slice(0, 40)}]`
    return s
  }
  const push = (line: Record<string, unknown>) => {
    log.push(line)
    if (log.length > MAX) log.shift()
  }
  const mods = (e: KeyboardEvent) =>
    [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean).join('+')
  for (const type of ['keydown', 'keyup', 'keypress'] as const) {
    addEventListener(
      type,
      (e) =>
        push({
          t: t(),
          phase: 'capture',
          type,
          key: e.key,
          code: e.code,
          mods: mods(e),
          repeat: e.repeat,
          composing: e.isComposing,
          target: desc(e.target),
          active: desc(document.activeElement),
          hasFocus: document.hasFocus(),
        }),
      true,
    )
    addEventListener(type, (e) => push({ t: t(), phase: 'bubble', type, key: e.key, prevented: e.defaultPrevented }))
  }
  for (const type of ['beforeinput', 'input'] as const) {
    addEventListener(
      type,
      (e) => {
        const i = e as InputEvent
        push({ t: t(), phase: 'capture', type, inputType: i.inputType, data: i.data, target: desc(e.target), hasFocus: document.hasFocus() })
      },
      true,
    )
  }
  for (const type of ['compositionstart', 'compositionend'] as const) {
    addEventListener(type, (e) => push({ t: t(), type, data: (e as CompositionEvent).data, target: desc(e.target) }), true)
  }
  for (const type of ['focusin', 'focusout'] as const) {
    addEventListener(
      type,
      (e) => push({ t: t(), type, target: desc(e.target), related: desc((e as FocusEvent).relatedTarget), hasFocus: document.hasFocus() }),
      true,
    )
  }
  // The window itself gaining or losing the focus (not an element's).
  addEventListener('focus', (e) => e.target === window && push({ t: t(), type: 'window-focus', hasFocus: document.hasFocus() }))
  addEventListener('blur', (e) => e.target === window && push({ t: t(), type: 'window-blur', hasFocus: document.hasFocus() }))
  document.addEventListener('visibilitychange', () => push({ t: t(), type: 'visibility', state: document.visibilityState }))
  addEventListener('pagehide', () => push({ t: t(), type: 'pagehide' }))
}

const pages = new Set<Page>()

/** Records the keys of every page this context opens from now on. */
export async function watchKeys(context: BrowserContext): Promise<void> {
  await context.addInitScript(record)
  for (const p of context.pages()) pages.add(p)
  context.on('page', (p) => pages.add(p))
}

/** On a failed test, attaches each watched page's record; then forgets the pages either way. */
export async function attachKeys(info: TestInfo): Promise<void> {
  const watched = [...pages]
  pages.clear()
  if (info.status === info.expectedStatus) return
  let n = 0
  for (const p of watched) {
    n++
    const body = p.isClosed()
      ? { url: null, closed: true }
      : await p
          .evaluate(() => ({ url: location.href, log: (window as Window & { agentloftKeys?: unknown[] }).agentloftKeys ?? null }))
          .catch((e: unknown) => ({ url: null, error: String(e) }))
    await info.attach(`keylog-${n}.json`, { body: JSON.stringify(body, null, 1), contentType: 'application/json' })
  }
}

/** For a spec file: every test's own page is watched, and a failure attaches the records. */
export function keyLog(test: TestType<any, any>): void {
  test.beforeEach(async ({ context }) => watchKeys(context))
  test.afterEach(async ({ context: _watched }, info) => attachKeys(info))
}
