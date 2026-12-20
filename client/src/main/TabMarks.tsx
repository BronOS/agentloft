// A tab's marks wherever the window lists it: its status when it has one, and what runs in it. An agent shows both,
// its status and its agent's mark; a shell or command shows its kind until it ends, then how it ended.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { AgentMark, KindMark, Status } from '../ui/kit.tsx'
import { tabStatus } from './tabs.ts'

export function TabMarks({ tab }: { tab: TabInfo }): ReactNode {
  const st = tabStatus(tab)
  return (
    <>
      {st ? <Status st={st.st} label={st.label} /> : null}
      {tab.agent ? <AgentMark glyph={tab.agent.mark} /> : st ? null : <KindMark kind={tab.kind} />}
    </>
  )
}
