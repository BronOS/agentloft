// The agents the daemon offers, one list per session that every reader shares: asked on each new connection and kept
// current by `agents.changed`. A menu row names an entry's agent and model by their labels; its state says whether it
// can start.

import type { AgentInfo, AgentsListResult, Launch } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useSyncExternalStore } from 'react'
import { App } from '../context.ts'
import type { Session } from '../session/session.ts'

type Client = NonNullable<Session['client']>

class AgentList {
  agents: AgentInfo[] | null = null
  /** The person said "Not now" to the question which agents they want on this computer. */
  notNow = false
  #readers = new Set<() => void>()
  #off: (() => void) | null = null
  #session: Session

  constructor(session: Session) {
    this.#session = session
  }

  subscribe = (cb: () => void): (() => void) => {
    this.#readers.add(cb)
    if (!this.#off) this.#start()
    return () => {
      this.#readers.delete(cb)
      if (!this.#readers.size) this.#stop()
    }
  }

  get = (): AgentInfo[] | null => this.agents
  getNotNow = (): boolean => this.notNow

  #set(list: AgentsListResult) {
    this.agents = list.agents
    this.notNow = list.notNow ?? false
    for (const cb of this.#readers) cb()
  }

  #start() {
    let offEvents: (() => void) | null = null
    const watch = (c: Client | null) => {
      offEvents?.()
      offEvents = null
      if (!c) return
      offEvents = c.on('agents.changed', (d) => this.#set(d))
      this.#session.call('agents.list', {}).then(
        (r) => this.#session.client === c && this.#set(r),
        () => {},
      )
    }
    const offClient = this.#session.onClient(watch)
    watch(this.#session.client)
    this.#off = () => {
      offClient()
      offEvents?.()
    }
  }

  #stop() {
    this.#off?.()
    this.#off = null
  }
}

const lists = new WeakMap<object, AgentList>()
const NOBODY = { subscribe: () => () => {}, get: () => null, getNotNow: () => false }

/** The daemon's agents, or null until they arrive (and for a guest, who may not ask). */
export function useAgents(): AgentInfo[] | null {
  const src = useList()
  return useSyncExternalStore(src.subscribe, src.get)
}

/** Whether the question which agents the person wants is put off on this computer. */
export function useNotNow(): boolean {
  const src = useList()
  return useSyncExternalStore(src.subscribe, src.getNotNow)
}

function useList() {
  // Outside the app (a part drawn on its own) there is no session to ask: nothing.
  const app = useContext(App)
  const may = !!app && app.model.settings !== null
  let list = app ? lists.get(app.session) : undefined
  if (app && may && !list) {
    list = new AgentList(app.session)
    lists.set(app.session, list)
  }
  return may && list ? list : NOBODY
}

/** An agent entry's mark: its agent's own (Codex is X), or its initial until the agents are known. */
export function agentGlyph(launch: Extract<Launch, { kind: 'agent' }>, agents: readonly AgentInfo[] | null): string {
  const agent = agents?.find((a) => a.id === launch.agent)
  return agent?.mark || (agent?.label ?? launch.agent).slice(0, 1).toUpperCase()
}

/** An agent entry in a few words: its model's label, else (no model chosen) its agent's. */
export function agentHint(launch: Extract<Launch, { kind: 'agent' }>, agents: readonly AgentInfo[] | null): string {
  const agent = agents?.find((a) => a.id === launch.agent)
  if (launch.model && launch.model !== 'default') return agent?.models.find((m) => m.id === launch.model)?.label ?? launch.model
  return agent?.label ?? launch.agent
}
