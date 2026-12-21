// Latest reply: a button on an agent's terminal that opens its latest reply in an overlay, to read, copy and note.
// Only the public plugin API, with `agents.read`: the reply comes from the adapter that claims the terminal, through
// core; with `agents.send`: the person's notes on the reply go to an agent through core's Send to agent.

import { AgentloftError, composeNotes, definePlugin } from 'agentloft:plugin'
import type {
  ActionTarget,
  AgentInfo,
  Ctx,
  ErrorCode,
  From,
  Json,
  PlacementId,
  ProjectId,
  Registration,
  ViewHandle,
  ViewInstance,
} from 'agentloft:plugin'
import { noteKey, Notes } from './notes.js'
import { Replies } from './replies.js'

const ACTION = 'reply'
const VIEW = 'reply'
/** How long a press, or a page's first ask, waits for its terminal's agent to be known (well under a request's 10 s). */
const KNOWN_MS = 3000
/** Sends whose outcome has not come yet, remembered at most. */
const SENDS_MAX = 64

/** A plain module's error (its `code` one of the SDK's) as the SDK's own, so the page reads its code and words. */
async function coded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (AgentloftError.is(e)) throw e
    const code = (e as { code?: unknown })?.code
    if (code === 'badParams' || code === 'limited' || code === 'failed') {
      throw new AgentloftError(code as ErrorCode, (e as Error).message)
    }
    throw e
  }
}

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

    // The running agents of each open project.
    const watching = new Map<ProjectId, Registration>()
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
        ctx.agents
          .watch((list: readonly AgentInfo[]) => void replies.onAgents(id, list), { project: id })
          .then((reg) => (watching.has(id) || !open.has(id) ? reg.dispose() : watching.set(id, reg)))
          .catch((e) => ctx.log.warn(`agents of ${id}: ${e}`))
      }
    })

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

    // The notes on each reply, in its project's store.
    const notes = new Notes((project) => ctx.storage.project(project))
    /** The reply a window's page of a view shows, as the key of its notes. */
    const shown = (placement: PlacementId, client?: number) => {
      const s = replies.shownAt(placement, client)
      return s ? { ...s, key: noteKey(s.terminal, s.turnId) } : null
    }
    /** Tells every page that shows the reply of `key` its notes now. */
    const tell = (key: string, list: Json) => {
      for (const p of pages) if (shown(p.placement, p.from?.client)?.key === key) p.post({ notes: list }).catch(() => {})
    }

    // A page asks for its reply: the one of the terminal its view was opened for, never one the page names. And for
    // the notes on the reply it shows, the same way.
    ctx.views.onMessage(VIEW, async (message, instance) => {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return null
      if ('get' in message) {
        const { reply, label } = await replies.forPage(instance.placement, instance.from?.client, KNOWN_MS)
        return reply ? { markdown: reply.markdown, at: reply.at, turnId: reply.turnId, label } : { markdown: null, label }
      }
      if (!('notes' in message)) return null
      const s = shown(instance.placement, instance.from?.client)
      if (message.notes === 'get') return { notes: s ? await notes.get(s.project, s.key) : [] }
      if (!s) throw new AgentloftError('failed', 'No reply is shown here to note.')
      const list = await coded(() => {
        if (message.notes === 'add') {
          return notes.add(s.project, s.key, { quote: message.quote, pos: message.pos, text: message.text })
        }
        if (message.notes === 'remove') return notes.remove(s.project, s.key, message.note)
        throw new AgentloftError('badParams', 'notes is one of get, add, remove')
      })
      tell(s.key, list)
      return { notes: list }
    })

    // Send to agent: the notes on the reply the asking window shows. The send is remembered with that reply and the
    // notes it carried, so its delivery clears those: not a note added while it waited, nor another reply's, even when
    // the page has moved on to a newer reply since.
    const sends = new Map<string, { project: ProjectId; key: string; sent: Awaited<ReturnType<Notes["get"]>> }>()
    ctx.views.onSendText(VIEW, (request) =>
      coded(async () => {
        const s = shown(request.placement, request.from?.client)
        if (!s) throw new AgentloftError('badParams', 'No reply is shown here: there are no notes to send.')
        const list = await notes.get(s.project, s.key)
        // The person reads why nothing went where they pressed Send: in their words, not the SDK's.
        if (!list.length) throw new AgentloftError('badParams', 'There are no notes to send.')
        let text: string
        try {
          text = composeNotes({
            // The tab's own title needs `terminals.read`, which this plugin does not ask for: the agent's label alone.
            about: `About: ${s.label}'s latest reply`,
            notes: list,
          })
        } catch (e) {
          if (AgentloftError.is(e) && e.code === 'limited') {
            throw new AgentloftError('limited', 'The notes come to more than 64 KiB, what one send takes. Remove some first.', {
              reason: 'tooBig',
            })
          }
          throw e
        }
        sends.set(request.id, { project: s.project as ProjectId, key: s.key, sent: list })
        for (const id of sends.keys()) if (sends.size > SENDS_MAX) sends.delete(id)
        return text
      })
    )
    ctx.views.onSendOutcome(VIEW, (outcome) => {
      const sent = sends.get(outcome.id)
      sends.delete(outcome.id)
      if (!sent || outcome.outcome !== 'delivered') return
      notes.drop(sent.project, sent.key, sent.sent).then(
        (left) => tell(sent.key, left),
        (e) => ctx.log.warn(`clearing the notes of a delivered send: ${e}`),
      )
    })

    ctx.actions.on(ACTION, async (target: ActionTarget, from: From) => {
      if (!('terminal' in target)) return
      // A press can be what started this backend: the agent it was pressed on is known once its project's first list
      // came, a signal of its own after the watches answered.
      await replies.whenKnown(target.terminal, KNOWN_MS)
      const agent = replies.agents.get(target.terminal) as AgentInfo | undefined
      // The window shows a press's error as a notice: the person reads why nothing opened.
      if (!agent) {
        throw new AgentloftError('failed', 'The agent in this tab is not known yet. Try again in a moment.')
      }
      const view = await ctx.views.open({
        view: VIEW,
        host: 'overlay',
        project: agent.project,
        key: `terminal-${target.terminal}`,
        title: `Latest reply: ${agent.label}`,
        focus: 'take',
        sendTo: { terminal: target.terminal },
        ...(from.client ? { client: from.client } : {}),
      })
      replies.opened(view.placement, target.terminal)
      handles.set(view.placement, view)
      void view.setMeta(agent.model ? `${agent.label} · ${agent.model}` : agent.label).catch(() => {})
      void view.closed.then(() => (replies.closed(view.placement), handles.delete(view.placement)))
    })
  },
})
