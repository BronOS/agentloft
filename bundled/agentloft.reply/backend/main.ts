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
import { Sends } from './sends.js'
import { clock } from '../view/clock.js'

const ACTION = 'reply'
const VIEW = 'reply'
/** How long a press, or a page's first ask, waits for its terminal's agent to be known (well under a request's 10 s). */
const KNOWN_MS = 3000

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

/**
 * A tab's title on one line: it is outside the notes' fence, where a line break or a control character would start a
 * line of the agent's instructions.
 */
const oneLine = (title: string) =>
  title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/ {2,}/g, ' ').trim()

/** A reply's time as the page and the picker show it: the system's own format. */
/** The overlay's title: the tab's, as the person named it, else the agent's label. */
/** The line typed after the notes: the person's own request, which the pasted notes are about. */
const TYPED = 'These are my notes on the reply above; please address each one.'

/** A page's clock: its locale, zone and hour cycle, each a short word. */
type Where = { locale?: string; timeZone?: string; hourCycle?: string }
/** A page's clock as it gave it: an object of short words, or refused. */
const whereOf = (w: unknown): Where => {
  const bad = () => new AgentloftError('badParams', 'where is the page’s locale, timeZone and hourCycle, each a short word.')
  if (typeof w !== 'object' || w === null || Array.isArray(w)) throw bad()
  const out: Where = {}
  for (const k of ['locale', 'timeZone', 'hourCycle'] as const) {
    const v = (w as Record<string, unknown>)[k]
    if (v === undefined) continue
    if (typeof v !== 'string' || v.length > 64) throw bad()
    out[k] = v
  }
  return out
}

const titleOf = (a: AgentInfo) => oneLine(a.title ?? '') || a.label

export default definePlugin({
  async activate(ctx: Ctx) {
    /** The pages of the view, by placement: a newer reply is posted to each. */
    let pages: readonly ViewInstance[] = []
    /** The open views, by placement: their title follows the tab's. */
    const handles = new Map<PlacementId, ViewHandle>()
    /** Each terminal's overlay title as last set. */
    const titles = new Map<unknown, string>()
    /** An agent's tab was renamed: its open views' titles follow. */
    const retitle = (list: readonly AgentInfo[]) => {
      for (const a of list) {
        const t = titleOf(a)
        if (titles.get(a.terminal) === t) continue
        titles.set(a.terminal, t)
        for (const [placement, h] of handles) {
          if (replies.views.get(placement) === a.terminal) void h.setTitle(t).catch(() => {})
        }
      }
    }
    /** Each open page's clock (its locale, zone and hour cycle), as it said with its last ask for a reply. */
    const clocks = new Map<PlacementId, Where>()
    const keep = (h: ViewHandle) => {
      handles.set(h.placement, h)
      void h.closed.then(() => {
        handles.delete(h.placement)
        clocks.delete(h.placement)
        replies.closed(h.placement)
      })
    }
    const replies = new Replies({
      latestReply: (terminal) => ctx.agents.latestReply(terminal),
      kinds: () => ctx.agents.kinds(),
      show: (terminal, on) => {
        ctx.actions.update(ACTION, { hidden: !on, target: { terminal } }).catch((e) =>
          ctx.log.warn(`button on terminal ${terminal}: ${e}`)
        )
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
          .watch((list: readonly AgentInfo[]) => {
            void replies.onAgents(id, list)
            retitle(list)
          }, { project: id })
          .then((reg) => (watching.has(id) || !open.has(id) ? reg.dispose() : watching.set(id, reg)))
          .catch((e) => ctx.log.warn(`agents of ${id}: ${e}`))
      }
    })

    // Pages opened before this backend started again: each view's key names its terminal.
    for (const v of await ctx.views.list({ view: VIEW }).catch(() => [])) {
      const terminal = Number(/^terminal-(\d+)$/.exec(v.key ?? '')?.[1])
      if (!Number.isInteger(terminal)) continue
      replies.opened(v.placement, terminal)
      keep(v)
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
    /** The replies of a page's terminal with notes, but the one it shows: the person goes back to them from there. */
    const unsent = async (s: NonNullable<ReturnType<typeof shown>>) => await notes.earlier(s.project, s.terminal, s.key)
    /**
     * Tells every page that shows the reply of `key` its notes now, and every other page of that terminal what notes
     * wait on its other replies.
     */
    const tell = (key: string, list: Json) => {
      for (const p of pages) {
        const s = shown(p.placement, p.from?.client)
        if (!s) continue
        if (s.key === key) p.post({ notes: list }).catch(() => {})
        if (key.startsWith(noteKey(s.terminal, ''))) {
          void unsent(s).then((u) => p.post({ unsent: u })).catch(() => {})
        }
      }
    }

    // A page asks for its reply: the one of the terminal its view was opened for, never one the page names. And for
    // the notes on the reply it shows, the same way.
    ctx.views.onMessage(VIEW, async (message, instance) => {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return null
      // A page back after this backend (re)started says which reply it shows, without asking for it again: the person
      // may be mid-note on it. Its notes go there from now on, and its text, when this backend has it, is kept for them.
      if ('showing' in message) {
        const turnId = (message as { showing?: unknown }).showing
        if (typeof turnId !== 'string' || !turnId || turnId.length > 200) throw new AgentloftError('badParams', 'showing names a reply by its turn.')
        const where = (message as { where?: unknown }).where
        if (where !== undefined) clocks.set(instance.placement, whereOf(where))
        const client = instance.from?.client
        const t = replies.views.get(instance.placement)
        if (t !== undefined) await replies.whenKnown(t, KNOWN_MS)
        const a = replies.at(instance.placement)
        if (!a) return { showing: false }
        const { reply: latest } = await replies.forPage(instance.placement, client, 0)
        const text = latest?.turnId === turnId ? latest : await notes.reply(a.project, noteKey(a.terminal, turnId))
        replies.give(instance.placement, client, turnId, text)
        return { showing: true }
      }
      if ('get' in message) {
        // The page's clock, so a time in the notes reads as the page writes it.
        const where = (message as { where?: unknown }).where
        if (where !== undefined) clocks.set(instance.placement, whereOf(where))
        const client = instance.from?.client
        // An earlier reply of this view's own terminal, with notes waiting on it.
        if (message.get === 'earlier') {
          const turnId = (message as { turnId?: unknown }).turnId
          if (typeof turnId !== 'string') throw new AgentloftError('badParams', 'An earlier reply is named by its turn.')
          const t = replies.views.get(instance.placement)
          if (t !== undefined) await replies.whenKnown(t, KNOWN_MS)
          const a = replies.at(instance.placement)
          if (!a) throw new AgentloftError('failed', 'No reply is shown here.')
          const key = noteKey(a.terminal, turnId)
          const kept = await notes.reply(a.project, key)
          // A reply too long to keep beside its notes is still gone back to, for its notes: to send or remove them.
          const left = kept ? null : await notes.get(a.project, key)
          if (!kept && !left?.length) throw new AgentloftError('failed', 'That reply is no longer kept: its notes were sent or removed.')
          replies.give(instance.placement, client, turnId, kept)
          const s = shown(instance.placement, client)!
          // The latest's time, for the page to tell two replies of one minute apart.
          const latestAt = replies.kept.get(a.terminal)?.at
          const reply = kept ?? { markdown: '', at: left![0]!.at, turnId, gone: true }
          return { ...reply, label: a.label, earlier: true, ...(latestAt ? { latestAt } : {}), unsent: await unsent(s) }
        }
        const { reply, label } = await replies.forPage(instance.placement, client, KNOWN_MS)
        const s = shown(instance.placement, client)
        if (!reply || !s) return { markdown: null, label, unsent: [] }
        return { markdown: reply.markdown, at: reply.at, turnId: reply.turnId, label, unsent: await unsent(s) }
      }
      if (!('notes' in message)) return null
      const s = shown(instance.placement, instance.from?.client)
      if (message.notes === 'get') return { notes: s ? await notes.get(s.project, s.key) : [] }
      if (!s) throw new AgentloftError('failed', 'No reply is shown here to note.')
      const list = await coded(() => {
        if (message.notes === 'add') {
          // The reply noted is kept with its notes: a newer one will replace it as the latest.
          const reply = replies.textOf(s.terminal, s.turnId)
          return notes.add(s.project, s.key, { quote: message.quote, pos: message.pos, text: message.text }, reply)
        }
        if (message.notes === 'remove') return notes.remove(s.project, s.key, message.note)
        throw new AgentloftError('badParams', 'notes is one of get, add, remove')
      })
      tell(s.key, list)
      return { notes: list }
    })

    // Send to agent: the notes on the reply the asking window shows. The send is remembered with that reply and the
    // notes it carried, so its delivery clears those: not a note added while it waited, nor another reply's, even when
    // the page has moved on to a newer reply since. Kept in the store, so an outcome after a restart still clears them.
    const sends = new Sends(ctx.storage.app)
    ctx.views.onSendText(VIEW, (request) =>
      coded(async () => {
        const s = shown(request.placement, request.from?.client)
        if (!s) throw new AgentloftError('badParams', 'No reply is shown here: there are no notes to send.')
        const list = await notes.get(s.project, s.key)
        // The person reads why nothing went where they pressed Send: in their words, not the SDK's.
        if (!list.length) throw new AgentloftError('badParams', 'There are no notes to send.')
        const tab = oneLine(s.title ?? '')
        // Notes on an earlier reply say which: the agent has written another since.
        const latest = replies.latestTurn(s.terminal) === s.turnId
        const at = latest ? undefined : (await notes.reply(s.project, s.key))?.at
        const others = latest || !at ? [] : [replies.kept.get(s.terminal)?.at, ...(await unsent(s)).map((u) => u.at)]
        const which = latest ? 'latest reply' : at ? `reply of ${clock(at, others, clocks.get(request.placement))}` : 'earlier reply'
        let text: string
        try {
          text = composeNotes({
            // The tab's title as the person names it, when the agent's info has it (not for a guest's act).
            about: `About: ${s.label}'s ${which}${tab ? ` in the tab "${tab}"` : ''}`,
            // The text may go to another agent than the reply's: "your last reply" would be about the wrong one.
            intro: `My notes on ${s.label}'s reply.`,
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
        await sends.remember(request.id, { project: s.project, key: s.key, sent: list })
        // Typed after the pasted notes, so the agent reads the request as the person's own words.
        return { text, typed: TYPED }
      })
    )
    ctx.views.onSendOutcome(VIEW, (outcome) => {
      sends.take(outcome.id).then(async (sent) => {
        if (!sent || outcome.outcome !== 'delivered') return
        tell(sent.key, await notes.drop(sent.project, sent.key, sent.sent as Awaited<ReturnType<Notes['get']>>))
      }).catch((e) => ctx.log.warn(`clearing the notes of a delivered send: ${e}`))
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
      const title = titleOf(agent)
      titles.set(target.terminal, title)
      const view = await ctx.views.open({
        view: VIEW,
        host: 'overlay',
        project: agent.project,
        key: `terminal-${target.terminal}`,
        title,
        focus: 'take',
        sendTo: { terminal: target.terminal, typed: TYPED },
        ...(from.client ? { client: from.client } : {}),
      })
      const again = handles.has(view.placement)
      replies.opened(view.placement, target.terminal)
      void view.setMeta(agent.model ? `${agent.label} · ${agent.model}` : agent.label).catch(() => {})
      if (!again) keep(view)
      else {
        void view.setTitle(title).catch(() => {})
        // Pressed again for a view already open: its pages show the latest reply.
        for (const p of pages) if (p.placement === view.placement) p.post({ show: 'latest' }).catch(() => {})
      }
    })
  },
})
