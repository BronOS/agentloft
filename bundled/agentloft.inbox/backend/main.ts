// Inbox: one list of what the sources on in a project have. Only the public plugin API, no network and no text of an item kept:
// sources.js follows the lists, state.js has what was put off, search.js the groups and pages, items.js the check of all that
// comes from a source.
//
// The screen (the view `inbox`) asks with `view.request`, and is told with `post`. Nothing of a source reaches a guest.
//
//   { do: 'look', q? }                      { count, known, sources: [Shown] }: the badge's number, and those of what the search finds.
//                                           `known` is false while it is not known yet who is on: no source is then no news
//   { do: 'rows', group, source?, q?, after? }  { rows, next? }: a group (`unread`, `snoozed`, `read`) of one source or of all,
//                                           the newest first, 100 at a time. A row is an item of the contract with its `source`,
//                                           and with `until` when it is put off (a time, or null for "until something new comes")
//   { do: 'open', source, id }              null. For the person's click
//   { do: 'read', source, id, rev, read }   { undo }, at once. When the source refuses, `told` says so later
//   { do: 'snooze', source, id, rev, until }  { undo }. `until` as in a row. Here and in `read`, `rev` is of the row that the
//                                           person saw: with another one by now it is refused, with the reason `changed`
//   { do: 'undo', undo }                    null. For the last acts, for as long as the backend runs
//   { do: 'signIn', source }                { started, state }. For the person's click; how it ended comes as `changed`
//
//   post { changed: true }                  ask again what you show
//   post { told: { source, id, text } }     a mark that the source did not take; the item is back as it was
//
//   Shown: { plugin, name, scope, can, state, waiting, bad, unread, snoozed, read }. `state` is the contract's, `waiting` is a
//   first list still to come, `bad` how many items were left out as unreadable, the last three how many are in each group.
//
// What fails rejects with an AgentloftError whose message is for the person.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { Ctx, ErrorCode, From, Json, PluginId, ProjectId, ViewInstance } from 'agentloft:plugin'
import { isId, isObject, isTime, stateFrom } from './items.js'
import { Latch } from './latch.js'
import { finds, groupOf, GROUPS, pageOf, wanted } from './search.js'
import { NEWS, Sources } from './sources.js'
import { Snoozes } from './state.js'

const VIEW = 'inbox'
const FEED = 'inbox-feed'
/** How often the clock is looked at: a snooze ends this late at most, also after a sleep. */
const TICK_MS = 15_000
/** Changes that come together are told once. */
const TOGETHER_MS = 100
const MOST_UNDO = 20
/** Longer is a mistake. */
const MOST_SNOOZE_MS = 366 * 24 * 60 * 60_000

type Method = (args: Json, options?: object) => Promise<Json>

const refusal = (code: ErrorCode, message: string, more?: object) => new AgentloftError(code, message, more)
const notThere = () => refusal('refused', 'It is no longer in the list.', { reason: 'notFound' })
const changed = () => refusal('refused', NEWS, { reason: 'changed' })
const isOwner = (from: From) => from.principal.kind === 'owner' && from.guest === undefined

let stop: (() => Promise<void>) | undefined

export default definePlugin({
  async activate(ctx: Ctx) {
    let pages: readonly ViewInstance[] = []
    let settings: Record<string, unknown> = {}
    const latch = new Latch()
    const snoozes = new Snoozes(ctx.storage.app)
    await snoozes.load()
    const sources = new Sources({
      collect: (project: string) => ctx.services.collect(FEED, { project: project as ProjectId }),
      call: (project: string, plugin: string, method: string, args: object, options: object) => {
        const feed = ctx.services.use(FEED, { project: project as ProjectId, to: plugin as PluginId }) as Record<string, Method>
        return feed[method]!(args as Json, options)
      },
      changed: () => latch.wake(),
    })
    /** What takes back the last acts, by a number. */
    const undos = new Map<number, () => Promise<unknown>>()
    let acts = 0
    const undoable = (back: () => Promise<unknown>) => {
      undos.set(++acts, back)
      undos.delete(acts - MOST_UNDO)
      return { undo: acts }
    }

    const tell = (message: Json) => {
      for (const p of pages) if (isOwner(p.from)) p.post(message).catch(() => {})
    }

    /** What a source has that the search finds, each item with its group. */
    const sorted = (source: ReturnType<typeof sources.in>[number], want = '') => {
      const now = Date.now()
      return source.items().filter((item) => finds(item, want)).map((item) => {
        const snooze = snoozes.of(source.plugin, item, now)
        return { item, group: groupOf(item, snooze), until: snooze?.until }
      })
    }
    /** What waits for the person in a project. An item without a read state is in the list and not in this number. */
    const countOf = (project: string) =>
      sources.in(project).flatMap((s) => sorted(s)).filter(({ item, group }) => group === 'unread' && item.read === false).length

    /** The number beside each view of Inbox, seen or not: by its place, what was last said. */
    let badges = new Map<number, number>()
    const badge = async () => {
      const now = new Map<number, number>()
      for (const view of await ctx.views.list({ view: VIEW })) {
        const count = countOf(view.project)
        if (badges.get(view.placement) !== count) await view.setBadge(count || null)
        now.set(view.placement, count)
      }
      badges = now
    }
    /** All that is said without being asked, in one loop of the plugin's own: no act of somebody else is behind it. */
    const run = async () => {
      for (;;) {
        const changed = await latch.wait(TICK_MS)
        if (snoozes.settle(sources, Date.now()) || changed) tell({ changed: true })
        // A view that is closing, or a daemon that is busy: the next round says it.
        await badge().catch(() => {})
        await latch.pause(TOGETHER_MS)
      }
    }

    const look = (project: string, q: unknown) => ({
      count: countOf(project),
      known: sources.knows(project),
      sources: sources.in(project).map((s) => {
        const rows = sorted(s, wanted(q))
        const [unread, snoozed, read] = GROUPS.map((g) => rows.filter((r) => r.group === g).length)
        const { name, scope, can } = s.about
        return { plugin: s.plugin, name, scope, can, state: s.state, waiting: s.waiting, bad: s.bad, unread, snoozed, read }
      }),
    })
    const rows = (project: string, m: Record<string, unknown>) => {
      const some = sources.in(project).filter((s) => m.source === undefined || s.plugin === m.source)
      const all = some.flatMap((s) =>
        sorted(s, wanted(m.q)).filter((r) => r.group === m.group).map(({ item, until }) => ({
          ...item,
          source: s.plugin,
          ...(until === undefined ? {} : { until: until === null ? null : new Date(until).toISOString() }),
        }))
      )
      return pageOf(all, m.after)
    }

    ctx.views.onMessage(VIEW, async (message: Json, page: ViewInstance) => {
      if (!isOwner(page.from)) throw refusal('refused', 'The inbox is the owner’s alone.')
      const m = (isObject(message) ? message : {}) as Record<string, unknown>
      const project = page.from.project as string
      if (m.do === 'look') return look(project, m.q) as unknown as Json
      if (m.do === 'rows') return rows(project, m) as unknown as Json
      if (m.do === 'undo') {
        const back = undos.get(m.undo as number)
        if (!back) throw refusal('refused', 'It is too late to undo that.')
        undos.delete(m.undo as number)
        await back()
        return null
      }

      const source = sources.in(project).find((s) => s.plugin === m.source)
      if (!source) throw refusal('refused', 'That source is off here.')
      // Nothing is waited for before the two calls that hand the click on: it counts for 2 s, and in this handler only.
      if (m.do === 'signIn') {
        try {
          const said = await source.ask('signIn', {}, { hand: true }, project)
          return { started: isObject(said) && (said as Record<string, unknown>).started === true, state: stateFrom((said as Record<string, unknown> | null)?.state) }
        } catch (e) {
          throw refusal('failed', source.why(e, 'did not start a sign-in.'))
        }
      }
      const item = isId(m.id) ? source.item(m.id) : undefined
      if (!item) throw notThere()
      if (m.do === 'open') {
        const args = { id: item.id, where: settings.where === 'tab' ? 'tab' : 'overlay', agent: typeof settings.agent === 'string' && settings.agent ? settings.agent : null }
        try {
          await source.ask('open', args, { hand: true }, project).catch((e: { reason?: string }) => {
            // The click was too old, and the source not asked: it opens, but not by itself in front.
            if (e?.reason !== 'noClick') throw e
            return source.ask('open', args, {}, project)
          })
        } catch (e) {
          const { code, reason } = e as { code?: string; reason?: string }
          // The SDK gives a code it does not know as a reason.
          if (code === 'notFound' || reason === 'notFound') throw notThere()
          throw refusal('failed', source.why(e, 'could not open it.'))
        }
        return null
      }
      if (m.do === 'read' && typeof m.read === 'boolean') {
        if (item.read === null || !source.about.can.includes('setRead')) throw refusal('refused', `${source.about.name} has no read marks.`)
        if (m.rev !== item.rev) throw changed()
        // Not waited for: the source may take a minute, and the page shows it at once. An undo is of what the person saw: it leaves
        // an item alone in which something new came.
        const { rev, read: before } = item
        const mark = async (read: boolean) => {
          const text = await source.mark({ id: item.id, rev }, read)
          if (text) tell({ told: { source: source.plugin, id: item.id, text } })
        }
        void mark(m.read)
        return undoable(() => (void mark(before), Promise.resolve()))
      }
      if (m.do === 'snooze' && (m.until === null || isTime(m.until))) {
        const until = m.until === null ? null : Date.parse(m.until as string)
        const ahead = until === null ? 1 : until - Date.now()
        if (ahead <= 0 || ahead > MOST_SNOOZE_MS) throw refusal('badParams', 'That time is over, or too far away.')
        if (m.rev !== item.rev) throw changed()
        const kept = async <T>(what: Promise<T>) => {
          try {
            return await what
          } catch (e) {
            const full = (e as { code?: string }).code === 'full'
            throw full ? refusal('limited', 'Too much is snoozed already.') : refusal('failed', 'It could not be kept.')
          } finally {
            latch.wake()
          }
        }
        const back = await kept(snoozes.set(source.plugin, item, until))
        return undoable(() => kept(back()))
      }
      throw refusal('badParams', 'The inbox does not know that.')
    })

    ctx.services.on(FEED, (event, data, from) => {
      if (from.principal.kind === 'plugin' && from.project) sources.event(from.principal.plugin, from.project, event, data)
    })
    await ctx.settings.watch((values) => {
      settings = values
      latch.wake()
    })
    await ctx.views.watch(VIEW, (list) => {
      // Who opens the panel wants to know who is on now.
      if (list.length > pages.length) sources.look()
      pages = list
      latch.wake()
    })
    await ctx.projects.watch((list) => sources.projects(list.map((p) => p.id)))
    void sources.run()
    void run()
    stop = async () => {
      sources.stop()
      latch.stop()
      await snoozes.saved()
    }
  },
  async deactivate() {
    await stop?.()
  },
})
