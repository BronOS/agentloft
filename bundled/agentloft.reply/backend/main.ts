// Latest reply: a button on an agent's terminal that opens its latest reply in an overlay, to read and copy. Only the
// public plugin API, with `agents.read`: the reply comes from the adapter that claims the terminal, through core.

import { definePlugin } from 'agentloft:plugin'
import type { ActionTarget, AgentInfo, Ctx, From, PlacementId, ProjectId, Registration, ViewHandle, ViewInstance } from 'agentloft:plugin'
import { Replies } from './replies.js'

const ACTION = 'reply'
const VIEW = 'reply'

export default definePlugin({
  async activate(ctx: Ctx) {
    /** The pages of the view, by placement: a newer reply is posted to each. */
    let pages: readonly ViewInstance[] = []
    /** The open views, by placement: an agent that leaves closes its own. */
    const handles = new Map<PlacementId, ViewHandle>()
    const replies = new Replies({
      latestReply: (terminal) => ctx.agents.latestReply(terminal),
      kinds: () => ctx.agents.kinds(),
      show: (terminal, on) => {
        ctx.actions.update(ACTION, { hidden: !on, target: { terminal } }).catch((e) =>
          ctx.log.warn(`button on terminal ${terminal}: ${e}`)
        )
      },
      close: (placement) => {
        const v = handles.get(placement)
        if (v) v.close().catch((e) => ctx.log.warn(`closing the reply of a closed tab: ${e}`))
      },
      post: (terminal, message) => {
        for (const p of pages) {
          if (replies.views.get(p.placement) === terminal) p.post(message).catch(() => {})
        }
      },
    })

    // It watches agents for as long as agentloft runs: a watch does not keep a backend up, and an idle stop would drop
    // the hidden state, so the button would come back on every terminal.
    await ctx.lifecycle.hold('Watches agents for their latest replies')

    // No button anywhere until a terminal is known to have a reply.
    await ctx.actions.update(ACTION, { hidden: true })
    replies.setKinds(await ctx.agents.kinds())

    // The running agents of each open project. A press can be what started this backend: it waits for the first list
    // of each project open at the start, so the agent it was pressed on is known.
    const watching = new Map<ProjectId, Registration>()
    const firsts: Promise<void>[] = []
    let starting = true
    await ctx.projects.watch((projects) => {
      const open = new Set(projects.filter((p) => p.open).map((p) => p.id))
      for (const [id, reg] of watching) {
        if (open.has(id)) continue
        reg.dispose()
        watching.delete(id)
        void replies.onAgents(id, [])
      }
      for (const id of open) {
        if (watching.has(id)) continue
        let first = () => {}
        if (starting) firsts.push(new Promise<void>((r) => (first = r)))
        ctx.agents
          .watch((list: readonly AgentInfo[]) => {
            void replies.onAgents(id, list).finally(first)
          }, { project: id })
          .then((reg) => (watching.has(id) || !open.has(id) ? reg.dispose() : watching.set(id, reg)))
          .catch((e) => {
            first()
            ctx.log.warn(`agents of ${id}: ${e}`)
          })
      }
      starting = false
    })
    const known = Promise.race([Promise.all(firsts), new Promise((r) => setTimeout(r, 3000))])

    // Pages opened before this backend started again: each view's key names its terminal.
    for (const v of await ctx.views.list({ view: VIEW }).catch(() => [])) {
      const terminal = Number(/^terminal-(\d+)$/.exec(v.key ?? '')?.[1])
      if (!Number.isInteger(terminal)) continue
      replies.opened(v.placement, terminal)
      handles.set(v.placement, v)
      void v.closed.then(() => (replies.closed(v.placement), handles.delete(v.placement)))
    }

    // The windows' pages, for posting a newer reply. A placement is forgotten only when its view closes: a list
    // without it may be one taken before any window attached.
    await ctx.views.watch(VIEW, (list) => {
      pages = list
    })

    // A page asks for its reply: the one of the terminal its view was opened for, never one the page names.
    ctx.views.onMessage(VIEW, async (message, instance) => {
      if (typeof message !== 'object' || message === null || !('get' in message)) return null
      const { reply, label } = await replies.forPage(instance.placement)
      return reply ? { markdown: reply.markdown, at: reply.at, turnId: reply.turnId, label } : { markdown: null, label }
    })

    ctx.actions.on(ACTION, async (target: ActionTarget, from: From) => {
      if (!('terminal' in target)) return
      await known
      const agent = replies.agents.get(target.terminal) as AgentInfo | undefined
      if (!agent) return
      const view = await ctx.views.open({
        view: VIEW,
        host: 'overlay',
        project: agent.project,
        key: `terminal-${target.terminal}`,
        title: `Latest reply: ${agent.label}`,
        focus: 'take',
        ...(from.client ? { client: from.client } : {}),
      })
      replies.opened(view.placement, target.terminal)
      handles.set(view.placement, view)
      void view.setMeta(agent.model ? `${agent.label} · ${agent.model}` : agent.label).catch(() => {})
      void view.closed.then(() => (replies.closed(view.placement), handles.delete(view.placement)))
    })
  },
})
