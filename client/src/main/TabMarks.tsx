// A tab's marks wherever the window lists it: its status when it has one, and what runs in it. An agent shows both,
// its status and its agent's mark; a shell or command shows its kind until it ends, then how it ended. An agent that
// another agent opened has one more, small mark after them, which names the tab it was opened from.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, type ReactNode } from 'react'
import { WinContext } from '../context.ts'
import { AgentMark, Icon, KindMark, Status } from '../ui/kit.tsx'
import { tabStatus } from './tabs.ts'

/** Who opened an agent tab, when an agent did (`agent.openedBy`, the owner's alone): that tab named while it is open.
 * `tabs`: the window's tabs, or null outside a window. Null for a tab the person opened. */
export function openedByWords(tab: TabInfo, tabs: ReadonlyMap<number, TabInfo> | null): string | null {
  const by = tab.agent?.openedBy
  if (by === undefined) return null
  if (!tabs) return 'Opened by an agent'
  const opener = tabs.get(by)
  return opener ? `Opened by the agent in ${opener.title}` : 'Opened by an agent in a tab now closed'
}

export function TabMarks({ tab }: { tab: TabInfo }): ReactNode {
  const st = tabStatus(tab)
  const win = useContext(WinContext)
  const by = openedByWords(tab, win?.tabs ?? null)
  return (
    <>
      {st ? <Status st={st.st} label={st.label} /> : null}
      {tab.agent ? <AgentMark glyph={tab.agent.mark} /> : st ? null : <KindMark kind={tab.kind} />}
      {/* Drawn only: the tab's own tooltip says it in words (TabRow's `tooltip`). */}
      {by ? (
        <span className="opened" title={by} aria-hidden="true">
          <Icon name="link" />
        </span>
      ) : null}
    </>
  )
}
