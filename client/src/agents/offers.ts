// What an agent offers a dialog that starts it, for the + menu's "Start an agent" and for the New tab menu's entries. Apart
// from the entries' dialog, which is a part of Settings and comes with it.

import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'

/** The efforts a model offers; "Default" passes nothing. */
export function effortsOf(agent: AgentInfo | undefined, model: string) {
  if (!agent) return []
  return agent.models.find((m) => m.id === model)?.efforts ?? agent.efforts
}

/** Why an agent would not start as it is, beside its name; ready and checking say nothing. */
export const STATE_WORDS: Partial<Record<AgentInfo['state'], string>> = {
  notInstalled: 'not installed',
  notSignedIn: 'not signed in',
  notApproved: 'not approved yet',
  failed: 'its check failed',
}
