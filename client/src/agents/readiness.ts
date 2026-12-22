// What an agent row in the + menu does, and what it says, from its agent's state. A row that cannot start as it is
// stays in its place, says why in a few words, and choosing it opens the way out. Being signed out never holds a start:
// the agent signs in in its own tab.

export type Way = 'start' | 'approve' | 'settings' | 'discover'

export interface Readiness {
  /** The reason in a few words, shown in place of the row's hint; null when nothing holds it. */
  held: string | null
  icon: 'warn' | 'power' | null
  way: Way
  /** Bundled and not approved yet: the row carries a New chip. */
  fresh: boolean
}

/**
 * `agent` is the agent as the daemon lists it, or undefined when no plugin offers it any more; `on` whether its plugin
 * is on in this project.
 */
export function readiness(agent: { state: string } | undefined, on: boolean): Readiness {
  const r = (held: string | null, icon: Readiness['icon'], way: Way, fresh = false): Readiness => ({ held, icon, way, fresh })
  if (!agent) return r('no plugin', 'warn', 'discover')
  if (agent.state === 'notApproved') return r(null, null, 'approve', true)
  if (!on) return r('off here', 'power', 'settings')
  switch (agent.state) {
    case 'notInstalled':
      return r('not installed', 'warn', 'settings')
    case 'failed':
      return r('its check failed', 'warn', 'settings')
    case 'notSignedIn':
      return r('not signed in', 'warn', 'start')
    default:
      return r(null, null, 'start')
  }
}
