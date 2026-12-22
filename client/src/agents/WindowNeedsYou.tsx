// The main window's "needs you" announcement: its project's agent tabs, learnt again on each new connection and when
// the window goes to another project, never in a guest's window. A window shows one project, so each window says its
// own and none says another's twice.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useApp } from '../context.ts'
import { needsYou } from '../main/tabs.ts'
import { NeedsYouRegion } from './NeedsYouRegion.tsx'

export function WindowNeedsYou({ project, tabs }: { project: string | null; tabs: readonly TabInfo[] }): ReactNode {
  const { session, guest } = useApp()
  const [connection, setConnection] = useState(0)
  useEffect(() => session.onClient((c) => c && setConnection((e) => e + 1)), [session])
  const agents = useMemo(() => tabs.filter((t) => t.agent).map((t) => ({ terminal: t.terminal, title: t.title, needs: needsYou(t) })), [tabs])
  if (guest) return null
  // Another project's tabs are learnt as a new connection's are: what needs the person there was already so.
  return <NeedsYouRegion tabs={agents} epoch={`${connection} ${project ?? ''}`} />
}
