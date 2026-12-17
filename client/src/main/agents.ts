// The agents the daemon offers, asked once per connection: a menu row names an entry's agent and model by their labels.

import type { AgentInfo, Launch } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState } from 'react'
import { useApp } from '../context.ts'

const asked = new WeakMap<object, Promise<AgentInfo[]>>()

/** The daemon's agents, or null until they arrive (and for a guest, who may not ask). Asked once connected: the window
 * may draw the last settings it knew before then. A failed ask is forgotten, so the next connection asks again. */
export function useAgents(): AgentInfo[] | null {
  const { session, model } = useApp()
  const may = model.settings !== null
  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  useEffect(() => {
    if (!may) return
    let live = true
    const ask = () => {
      if (session.getView().status.kind !== 'live') return
      let p = asked.get(session)
      if (!p) {
        p = session.call('agents.list', {}).then((r) => r.agents)
        asked.set(session, p)
        p.catch(() => asked.get(session) === p && asked.delete(session))
      }
      p.then(
        (a) => live && setAgents(a),
        () => {},
      )
    }
    ask()
    const off = session.subscribe(ask)
    return () => {
      live = false
      off()
    }
  }, [session, may])
  return agents
}

/** An agent entry's mark: its agent's initial, as the mock-ups draw it. */
export function agentGlyph(launch: Extract<Launch, { kind: 'agent' }>, agents: readonly AgentInfo[] | null): string {
  const label = agents?.find((a) => a.id === launch.agent)?.label ?? launch.agent
  return label.slice(0, 1).toUpperCase()
}

/** An agent entry in a few words: its model's label, else (no model chosen) its agent's. */
export function agentHint(launch: Extract<Launch, { kind: 'agent' }>, agents: readonly AgentInfo[] | null): string {
  const agent = agents?.find((a) => a.id === launch.agent)
  if (launch.model && launch.model !== 'default') return agent?.models.find((m) => m.id === launch.model)?.label ?? launch.model
  return agent?.label ?? launch.agent
}
