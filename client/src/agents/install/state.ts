// Whether an agent is on the computer, and where its install is, from the daemon's list: what the + menu, the empty
// project and the tabs need to know before any of the install's own screens is loaded.

import type { AgentInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'

type Known = Pick<AgentInfo, 'installer' | 'found' | 'state'>

/** It is not on this computer. For one agentloft can install the daemon's own look counts: its plugin's check runs only
 * once the plugin is approved, and may lag behind. */
export const isMissing = (a: Known): boolean => (a.installer ? a.found === false : a.state === 'notInstalled')

/** The computer has no agent yet, and none is on its way: an empty project asks which ones the person wants. */
export const noAgentYet = (agents: readonly AgentInfo[] | null): boolean =>
  !!agents?.some((a) => a.installer) && agents.every((a) => isMissing(a) && (!a.installing || a.installing.state === 'next'))

/** The labels of the agents that wait for the one installed now. */
export const waiting = (agents: readonly AgentInfo[] | null): AgentInfo[] => (agents ?? []).filter((a) => a.installing?.state === 'next')

/** The one whose installer holds the others: it runs, or failed. */
export const inFront = (agents: readonly AgentInfo[] | null): AgentInfo | undefined =>
  agents?.find((a) => a.installing && a.installing.state !== 'next')

export const namesOf = (agents: readonly { label: string }[]): string => agents.map((a) => a.label).join(' and ')

// ---- advice the person hid ------------------------------------------------------------------------------------------

const KEY = 'agentloft.hidden-advice'
const read = (): string[] => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(kept) ? kept.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}
export const isHidden = (what: string): boolean => read().includes(what)
/** Hidden in this browser for good. */
export function hide(what: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...new Set([...read(), what])]))
  } catch {
    // Without a place to keep it, it is back the next time.
  }
}

// ---- a tab's own notices --------------------------------------------------------------------------------------------

/** The tabs this window saw an installer in: the agent that takes one over still has the last words of its install to say. */
const installedHere = new Set<number>()

export interface Said {
  agent: AgentInfo
  /** Its installer runs or ran here. */
  install: boolean
  /** Its own sign-in is on the screen below. */
  signIn: boolean
  /** Said once it is signed in, until the person hides it. */
  advice: boolean
  path: boolean
}

/** What installing or signing in has to say above a tab; null for nearly every tab, which then loads none of it. */
export function saidOf(tab: TabInfo, agents: readonly AgentInfo[] | null): Said | null {
  if (tab.install) {
    installedHere.add(tab.terminal)
    const agent = agents?.find((a) => a.id === tab.install)
    return agent?.installing?.terminal === tab.terminal ? { agent, install: true, signIn: false, advice: false, path: false } : null
  }
  const agent = tab.agent && agents?.find((a) => a.id === tab.agent!.agent && a.plugin === tab.agent!.adapter)
  if (!agent?.installer || (tab.state.kind !== 'running' && tab.state.kind !== 'resuming')) return null
  const signIn = !!tab.signIn && agent.state === 'notSignedIn'
  const ready = agent.state === 'ready'
  const advice = ready && !!agent.advice && !isHidden(`advice ${agent.id}`)
  const path = ready && !!agent.pathLine && installedHere.has(tab.terminal) && !isHidden('path')
  return signIn || advice || path ? { agent, install: false, signIn, advice, path } : null
}
