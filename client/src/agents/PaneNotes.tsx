// The notices above one agent's terminal, over the session: the daemon's reason and queue, and what each button
// does; and above an installer's, how it goes. The owner's only: a guest is told no reason and sees no queue.

import type { Methods, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useEffect, useState, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { navigate } from '../router.ts'
import { toast } from '../ui/toast.tsx'
import { AgentNotes, type QueuedText } from './AgentNotes.tsx'
import { useAgents } from '../main/agents.ts'
import { lazyPart } from '../ui/lazyPart.tsx'
import { saidOf } from './install/state.ts'

const Strips = lazyPart(
  () => import('./install/Strips.tsx').then((m) => m.Strips),
  () => null,
)

export function PaneNotes({ tab, project }: { tab: TabInfo; project: string }): ReactNode {
  const said = saidOf(tab, useAgents())
  return (
    <>
      <Notes tab={tab} project={project} />
      {said ? (
        <Suspense fallback={null}>
          <Strips key={tab.terminal} tab={tab} said={said} />
        </Suspense>
      ) : null}
    </>
  )
}

function Notes({ tab, project }: { tab: TabInfo; project: string }): ReactNode {
  const { session, model, guest } = useApp()
  const a = tab.agent
  const queued = guest ? 0 : (a?.queued ?? 0)
  const [queue, setQueue] = useState<QueuedText[] | null>(null)
  // The waiting texts are asked for only while some wait, again when their number changes, and on each new
  // connection: a window draws its first model before its connection takes calls, so a first ask can be refused.
  // The connection's listener only asks (no state is set while the session tells its listeners).
  useEffect(() => {
    if (!queued) return
    let live = true
    const ask = () =>
      session.call('agents.queue', { terminal: tab.terminal }).then(
        (r) => live && setQueue(r.queued.map((q) => ({ send: q.send, from: q.from.kind !== 'plugin' ? q.from.kind : { plugin: q.from.plugin, name: q.from.name }, preview: q.preview }))),
        () => live && setQueue(null),
      )
    const off = session.onClient((c) => void (c && ask()))
    if (session.client) void ask()
    return () => {
      live = false
      off()
    }
  }, [session, tab.terminal, queued])
  if (guest || !a) return null
  const call = <M extends keyof Methods>(method: M, params: Methods[M]['params'], done?: string) =>
    void session.call(method, params).then(
      () => done && toast(done),
      (e: unknown) => toast(`${a.label}: ${why(e)}`, { error: true }),
    )
  const adapter = a.adapter
  const name = model.projects.find((p) => p.id === project)?.name ?? project
  return (
    <AgentNotes
      title={tab.title}
      agent={a.label}
      project={name}
      why={a.why ?? null}
      queued={queued}
      queue={queued ? queue : null}
      freshOffer={a.freshOffer}
      code={tab.state.kind === 'exited' ? tab.state.code : null}
      acts={{
        restartPlugin: () => adapter && call('plugin.restart', { plugin: adapter }),
        turnOn: () => adapter && call('plugin.enable', { plugin: adapter, project, on: true }),
        showLog: () => adapter && navigate({ page: 'settings', section: 'plugin', sub: adapter }),
        checkSetup: () => navigate({ page: 'settings', section: 'agents', sub: a.agent }),
        findPlugin: () => navigate({ page: 'settings', section: 'plugins', sub: 'discover' }),
        clearQueue: () => call('agents.clear', { terminal: tab.terminal }),
        fresh: () => call('terminal.restart', { terminal: tab.terminal, fresh: true }),
        resume: () => call('terminal.restart', { terminal: tab.terminal }),
      }}
    />
  )
}
