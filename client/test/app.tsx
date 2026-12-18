// Renders a screen inside the app's context with a fake session that records calls.

import type { Methods, StateSnapshot, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { App } from '../src/context.ts'
import { fromSnapshot } from '../src/session/model.ts'
import type { Session } from '../src/session/session.ts'
import { snapshot } from './daemon-stub.ts'

export type Call = { method: keyof Methods; params: unknown }

export function tab(terminal: number, title: string, over: Partial<TabInfo> = {}): TabInfo {
  return { terminal, project: 'p1', title, kind: 'shell', argv: null, run: 1, state: { kind: 'running' }, ...over }
}

/** A connected client in a test: its events never come. */
const stub = () => ({ connection: 1, on: () => () => {} })

export function renderInApp(
  ui: ReactNode,
  opts: { tabs?: TabInfo[]; projects?: StateSnapshot['projects']; access?: StateSnapshot['access']; settings?: StateSnapshot['settings']; plugins?: StateSnapshot['plugins']; actions?: StateSnapshot['actions']; views?: StateSnapshot['views']; layouts?: StateSnapshot['layouts']; guest?: boolean; live?: boolean; answer?: (m: keyof Methods, p: unknown) => unknown } = {},
) {
  const calls: Call[] = []
  // Offline unless `live`: a connected client is a stub whose events never come. `setClient` connects (or, with null,
  // drops) the session as a reconnect would.
  let client: unknown = opts.live ? stub() : null
  const listeners = new Set<(c: unknown) => void>()
  const setClient = (c: 'new' | null) => {
    client = c === 'new' ? stub() : null
    for (const l of listeners) l(client)
  }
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
    subscribe: () => () => {},
    getView: () => ({ status: { kind: 'live' }, model: null, updated: false }),
  } as unknown as Session
  const model = fromSnapshot(snapshot({ tabs: opts.tabs ?? [], access: opts.access ?? null, settings: opts.settings ?? null, ...(opts.plugins !== undefined ? { plugins: opts.plugins } : {}), ...(opts.actions !== undefined ? { actions: opts.actions } : {}), ...(opts.views ? { views: opts.views } : {}), ...(opts.layouts ? { layouts: opts.layouts } : {}), ...(opts.projects ? { projects: opts.projects } : {}) }))
  const r = render(
    <App.Provider value={{ session, model, look: { theme: 'hearth', scheme: 'light' }, guest: opts.guest ?? false }}>{ui}</App.Provider>,
  )
  return { ...r, calls, model, setClient }
}
