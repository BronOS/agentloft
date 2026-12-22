// The desktop app's `<webview>` for a page of the Browser. The app's main process decides what it may be and do; this
// only asks for an address in the Browser's own session, and tells what became of it.

import { BROWSER_PARTITION } from '@agentloft/sdk/bridge.ts'
import { useEffect, useImperativeHandle, useRef, type ReactNode, type Ref } from 'react'

export interface WebViewHandle {
  step(by: 1 | -1): void
}

/** The part of Electron's `<webview>` used here. */
interface WebViewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
}

/** Chromium's error for a load that another one took over: not a failure. */
const ABORTED = -3

/** A failed load, in words. */
export function failureWords(code: number, url: string): string {
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // Not a URL: named as it is.
  }
  if (code <= -200 && code > -300) return `The certificate of ${host} is not valid, and agentloft does not open pages with certificate errors. Your own browser lets you decide.`
  if (code === -105 || code === -137) return `There is no site at ${host}. Check the address.`
  if (code === -106) return 'This computer is offline.'
  if (code === -102) return `Nothing answers at ${host}. It may be down, or it uses another port.`
  return `${host} could not be loaded (error ${code}).`
}

/** What a file's address starts with: its port and this device's key; null for any other address. */
export const fileKey = (url: string): string | null => /^http:\/\/localhost:\d+\/[0-9a-f]{32}\//.exec(url)?.[0] ?? null

export function WebView({
  ref,
  url,
  loads,
  name,
  hidden,
  onReport,
  onCan,
}: {
  ref: Ref<WebViewHandle>
  url: string
  loads: number
  name: string
  hidden: boolean
  onReport: (r: { url?: string; title?: string; failed?: string }) => void
  onCan: (can: { back: boolean; forward: boolean }) => void
}): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const el = useRef<WebViewElement | null>(null)
  const ready = useRef(false)
  const heard = useRef({ onReport, onCan })
  useEffect(() => {
    heard.current = { onReport, onCan }
  })
  const wanted = useRef(url)

  useImperativeHandle(ref, () => ({
    step(by) {
      if (!ready.current) return
      if (by < 0) el.current?.goBack()
      else el.current?.goForward()
    },
  }))

  // Made once and kept: its own history is what Back and Forward go through.
  useEffect(() => {
    const v = document.createElement('webview') as WebViewElement
    v.setAttribute('partition', BROWSER_PARTITION)
    // A new window reaches the app's main process, which opens it in the system's browser.
    v.setAttribute('allowpopups', '')
    v.setAttribute('src', wanted.current)
    const say = (r: Parameters<typeof onReport>[0]) => heard.current.onReport(r)
    const can = () => heard.current.onCan({ back: v.canGoBack(), forward: v.canGoForward() })
    let failed = false
    v.addEventListener('dom-ready', () => {
      // An address asked for before the view was ready.
      if (!ready.current && v.getAttribute('src') !== wanted.current) void v.loadURL(wanted.current).catch(() => {})
      ready.current = true
      can()
    })
    v.addEventListener('did-start-loading', () => (failed = false))
    v.addEventListener('did-navigate', (e) => {
      if (failed) return
      say({ url: (e as Event & { url: string }).url })
      can()
    })
    v.addEventListener('did-navigate-in-page', (e) => {
      const n = e as Event & { url: string; isMainFrame: boolean }
      if (!n.isMainFrame) return
      say({ url: n.url })
      can()
    })
    v.addEventListener('page-title-updated', (e) => {
      const t = e as Event & { title: string; explicitSet: boolean }
      if (t.explicitSet && !failed) say({ title: t.title })
    })
    v.addEventListener('did-fail-load', (e) => {
      const f = e as Event & { errorCode: number; validatedURL: string; isMainFrame: boolean }
      if (!f.isMainFrame || f.errorCode === ABORTED) return
      failed = true
      say({ failed: failureWords(f.errorCode, f.validatedURL) })
    })
    el.current = v
    box.current?.replaceChildren(v)
    return () => {
      ready.current = false
      el.current = null
      v.remove()
    }
  }, [])

  // Each later load, the same address again included. And a file's under another key: the daemon started again, and the
  // old address is dead.
  const first = useRef(loads)
  const key = useRef(fileKey(url))
  useEffect(() => {
    wanted.current = url
    const now = fileKey(url)
    if (first.current === loads && key.current === now) return
    first.current = loads
    key.current = now
    if (ready.current) void el.current?.loadURL(url).catch(() => {})
  }, [url, loads])

  useEffect(() => {
    const v = el.current
    if (!v) return
    v.setAttribute('aria-label', name)
    v.hidden = hidden
  }, [name, hidden])

  return <div className="wv" hidden={hidden} ref={box} />
}
