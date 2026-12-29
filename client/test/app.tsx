// Renders a screen inside the app's context with a fake session that records calls.

import type { FileInfo, Methods, StateSnapshot, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, render } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { clientDefaults, type ClientSettings } from '@agentloft/sdk/client-settings.ts'
import { App, type AppContext } from '../src/context.ts'
import { where } from '../src/keys.ts'
import { setOwn } from '../src/own.ts'
import { fromSnapshot } from '../src/session/model.ts'
import type { Model } from '../src/session/model.ts'
import type { Session } from '../src/session/session.ts'
import { snapshot } from './daemon-stub.ts'

export type Call = { method: keyof Methods; params: unknown }

/** Until the host has drawn: nothing to change yet. */
const unset = (_m: Model): void => {}

/** The app's context, with a model a test may change as the daemon's events would. */
function Host({ start, value, children, setter }: { start: Model; value: Omit<AppContext, 'model'>; children: ReactNode; setter: (set: (m: Model) => void) => void }) {
  const [model, setModel] = useState(start)
  setter(setModel)
  return <App.Provider value={{ ...value, model }}>{children}</App.Provider>
}

export function tab(terminal: number, title: string, over: Partial<TabInfo> = {}): TabInfo {
  return { terminal, project: 'p1', title, kind: 'shell', argv: null, run: 1, state: { kind: 'running' }, ...over }
}


export function renderInApp(
  ui: ReactNode,
  opts: { own?: Partial<ClientSettings>; tabs?: TabInfo[]; projects?: StateSnapshot['projects']; access?: StateSnapshot['access']; settings?: StateSnapshot['settings']; plugins?: StateSnapshot['plugins']; actions?: StateSnapshot['actions']; views?: StateSnapshot['views']; layouts?: StateSnapshot['layouts']; guest?: boolean; live?: boolean; files?: FileInfo[]; answer?: (m: keyof Methods, p: unknown) => unknown } = {},
) {
  const calls: Call[] = []
  // This client's own settings: the defaults, with the test's.
  setOwn({ ...clientDefaults(where().mac), ...opts.own })
  /** A connected client in a test: its events come only from `emit`. */
  const heard = new Set<{ topic: string; handler: (data: unknown) => void }>()
  const stub = () => ({
    connection: 1,
    on: (topic: string, handler: (data: unknown) => void) => {
      const h = { topic, handler }
      heard.add(h)
      return () => void heard.delete(h)
    },
  })
  const emit = (topic: string, data: unknown) => act(() => [...heard].forEach((h) => h.topic === topic && h.handler(data)))
  // Offline unless `live`: a connected client is a stub whose events come only from `emit`. `setClient` connects (or, with null,
  // drops) the session as a reconnect would.
  let client: unknown = opts.live ? stub() : null
  const listeners = new Set<(c: unknown) => void>()
  const setClient = (c: 'new' | null) => {
    client = c === 'new' ? stub() : null
    for (const l of listeners) l(client)
  }
  const watching = new Set<() => void>()
  const session = {
    role: opts.guest ? 'guest' : 'owner',
    get client() {
      return client
    },
    call: (method: keyof Methods, params: unknown) => {
      calls.push({ method, params })
      // As the real session: a refusal is a rejected promise, never a throw.
      try {
        return Promise.resolve(opts.answer?.(method, params) ?? {})
      } catch (e) {
        return Promise.reject(e)
      }
    },
    onClient: (l: (c: unknown) => void) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    subscribe: (l: () => void) => {
      watching.add(l)
      return () => void watching.delete(l)
    },
    get view() {
      return view
    },
    getView: () => {
      if (opts.files?.some((f, i) => f !== seen?.[i])) view = viewOf((seen = opts.files.slice()))
      return view
    },
  } as unknown as Session
  const model = fromSnapshot(snapshot({ tabs: opts.tabs ?? [], access: opts.access ?? null, settings: opts.settings ?? null, ...(opts.plugins !== undefined ? { plugins: opts.plugins } : {}), ...(opts.actions !== undefined ? { actions: opts.actions } : {}), ...(opts.views ? { views: opts.views } : {}), ...(opts.layouts ? { layouts: opts.layouts } : {}), ...(opts.projects ? { projects: opts.projects } : {}) }))
  // One object until the test changes a file, as the real session's until an event: what subscribes to it would draw for ever.
  const viewOf = (files: readonly FileInfo[] | undefined) => ({ status: { kind: 'live' }, model: files ? { ...model, files: Object.fromEntries(files.map((f) => [f.id, f])) } : null, updated: false })
  let seen = opts.files?.slice()
  let view = viewOf(seen)
  let setModel: (m: Model) => void = unset
  const r = render(
    <Host start={model} value={{ session, look: { theme: 'hearth', scheme: 'light' }, guest: opts.guest ?? false }} setter={(s) => (setModel = s)}>
      {ui}
    </Host>,
  )
  /** A new model, as an event would bring it. */
  const update = (f: (m: Model) => Model) => act(() => setModel(f(model)))
  /** The session's own model after one event, which hears of it before anything is drawn. */
  const change = (m: Model) => {
    view = { ...view, model: m }
    for (const l of watching) l()
  }
  return { ...r, calls, model, session, setClient, update, change, emit }
}
