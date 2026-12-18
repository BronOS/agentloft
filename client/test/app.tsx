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

export function renderInApp(
  ui: ReactNode,
  opts: { tabs?: TabInfo[]; projects?: StateSnapshot['projects']; access?: StateSnapshot['access']; settings?: StateSnapshot['settings']; plugins?: StateSnapshot['plugins']; actions?: StateSnapshot['actions']; views?: StateSnapshot['views']; layouts?: StateSnapshot['layouts']; guest?: boolean; answer?: (m: keyof Methods, p: unknown) => unknown } = {},
) {
  const calls: Call[] = []
  const session = {
    role: opts.guest ? 'guest' : 'owner',
    client: null,
    call: (method: keyof Methods, params: unknown) => {
      calls.push({ method, params })
      return Promise.resolve(opts.answer?.(method, params) ?? {})
    },
    onClient: () => () => {},
    subscribe: () => () => {},
    getView: () => ({ status: { kind: 'live' }, model: null, updated: false }),
  } as unknown as Session
  const model = fromSnapshot(snapshot({ tabs: opts.tabs ?? [], access: opts.access ?? null, settings: opts.settings ?? null, ...(opts.plugins !== undefined ? { plugins: opts.plugins } : {}), ...(opts.actions !== undefined ? { actions: opts.actions } : {}), ...(opts.views ? { views: opts.views } : {}), ...(opts.layouts ? { layouts: opts.layouts } : {}), ...(opts.projects ? { projects: opts.projects } : {}) }))
  const r = render(
    <App.Provider value={{ session, model, look: { theme: 'hearth', scheme: 'light' }, guest: opts.guest ?? false }}>{ui}</App.Provider>,
  )
  return { ...r, calls, model }
}
