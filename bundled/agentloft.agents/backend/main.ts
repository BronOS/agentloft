// Agents from agents: the `aloft agent` command, so an agent (or the person in their own shell) lists the project's
// agent tabs, opens a new one, sends it text and waits for its reply, and makes a room for its agents. Only the public
// plugin API: `agents.read`, `agents.open`, `agents.send` and `rooms`; every text goes through core's send gate, and a tab it opens takes the caller's
// origin (core sets it from the call). The work is in `commands.js`; this file gives it `ctx`.

import { definePlugin } from 'agentloft:plugin'
import type { AgentInfo, Ctx, Json, ProjectId, RoomId, SendHandle, SendOutcome, TerminalId } from 'agentloft:plugin'
import { newLimits, OPENS_A_MINUTE, run } from './commands.js'

/** The store's keys: when this plugin's last text reached each tab, and the tabs it opened with its recent opens. */
const DELIVERED = 'delivered'
const OPENED = 'opened'
/** Who opened each tab this plugin opened, and how deep it is, by tab id (never used twice): kept while the tab is out
 * of the list too (moved to a panel), so a move never resets its depth. The newest are kept. */
const DEPTHS = 'depths'
const KEPT_DEPTHS = 10_000
/** Sends whose outcome a command still waits for: at most this many kept. */
const KEPT_SENDS = 200

/** A tab this plugin opened: who asked (a tab, or null for the person) and how deep in agents opening agents. */
type Tab = { terminal: number; by: number | null; depth: number }
type Opened = Record<string, { tabs: Tab[]; at: number[] }>

export default definePlugin({
  async activate(ctx: Ctx) {
    const read = async <T>(key: string, empty: T): Promise<T> => ((await ctx.storage.app.get(key))?.value as T) ?? empty
    /** When this plugin's latest text was delivered to each tab (this machine's clock, ms). */
    const delivered: Record<string, number> = await read(DELIVERED, {})
    const opened: Opened = await read(OPENED, {})
    const depths: Record<string, { by: number | null; depth: number }> = await read(DEPTHS, {})
    const handles = new Map<string, SendHandle>()
    const outcomes = new Map<string, SendOutcome>()

    /** A send's outcome, from its handle or (for one sent before a restart) the plugin's handler: kept, and a
     * delivery's time noted for `wait`. */
    const noted = (o: SendOutcome, terminal = o.terminal) => {
      outcomes.set(o.id, o)
      while (outcomes.size > KEPT_SENDS) outcomes.delete(outcomes.keys().next().value!)
      if (o.outcome === 'delivered' && terminal !== undefined) {
        delivered[String(terminal)] = Date.now()
        void ctx.storage.app.set(DELIVERED, delivered as unknown as Json).catch((e) => ctx.log.warn(`keeping a delivery: ${e}`))
      }
    }
    ctx.agents.onSendOutcome((o) => noted(o))

    // Every agent tab this plugin reaches, kept current by the plugin's own watch (no command's cause), so its count of
    // the tabs it opened never drops one a caller's list leaves out (a tab in a panel). None yet: the caller's list.
    let live: Set<number> | undefined
    void ctx.agents.watch((agents) => (live = new Set(agents.map((a) => a.terminal as number))))
      .catch((e) => ctx.log.warn(`watching the agents: ${e}`))

    const mine = (project: ProjectId) => (opened[project] ??= { tabs: [], at: [] })
    const host = {
      list: (project: ProjectId) => ctx.agents.list({ project }),
      kinds: () => ctx.agents.kinds(),
      open: async (project: ProjectId, agent: string, o: { model?: string; effort?: string; name?: string }) =>
        (await ctx.agents.open({ project, agent, ...o, place: { kind: 'tab' } })).terminal,
      send: async (terminal: number, text: string) => {
        const h = await ctx.agents.send(terminal as TerminalId, text)
        h.outcome.then((o) => noted(o, terminal as TerminalId), (e) => ctx.log.warn(`a send's outcome: ${e}`))
        handles.set(h.id, h)
        while (handles.size > KEPT_SENDS) handles.delete(handles.keys().next().value!)
        return { id: h.id }
      },
      outcome: async (id: string, ms: number) => {
        const known = outcomes.get(id)
        if (known) return known
        const h = handles.get(id)
        if (!h) return null
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))
        try {
          return await Promise.race([h.outcome, late])
        } finally {
          clearTimeout(timer)
        }
      },
      latestReply: (terminal: number) => ctx.agents.latestReply(terminal as TerminalId),
      watch: async (project: ProjectId, handler: (agents: readonly AgentInfo[]) => void) => {
        const reg = await ctx.agents.watch(handler, { project })
        return () => reg.dispose()
      },
      delivered: (terminal: number) => delivered[String(terminal)],
      opened: {
        /** This plugin's tabs still open in the project: in its own watch's list or the caller's (`listed`). A tab
         * in neither is closed: the watch keeps one a caller does not see (in a panel), the caller's list one in a
         * project the plugin was turned on in after its watch began. */
        count: (project: ProjectId, listed: readonly AgentInfo[]) => {
          const open = new Set([...(live ?? []), ...listed.map((a) => a.terminal as number)])
          const m = mine(project)
          m.tabs = m.tabs.filter((t) => open.has(t.terminal))
          return m.tabs.length
        },
        /** One more open now, unless the minute's are used. */
        allow: (project: ProjectId, now: number) => {
          const m = mine(project)
          m.at = m.at.filter((t) => now - t < 60_000)
          if (m.at.length >= OPENS_A_MINUTE) return false
          m.at.push(now)
          return true
        },
        record: async (project: ProjectId, terminal: number, { by, depth }: { by: number | null; depth: number }) => {
          mine(project).tabs.push({ terminal, by, depth })
          depths[String(terminal)] = { by, depth }
          // Ids only grow, and integer keys keep that order: the first are the oldest.
          for (const old of Object.keys(depths).slice(0, -KEPT_DEPTHS)) delete depths[old]
          await ctx.storage.app.set(OPENED, opened as unknown as Json)
          await ctx.storage.app.set(DEPTHS, depths as unknown as Json)
        },
        /** Who opened a tab this plugin opened, and how deep it is; none: not opened this way. */
        of: (_project: ProjectId, terminal: number) => depths[String(terminal)],
      },
      rooms: {
        create: (project: ProjectId, title: string) => ctx.rooms.create({ project, title }),
        invite: async (room: RoomId, name: string) => (await ctx.rooms.invite(room, { name, coordinator: true })).command,
        drop: async (room: RoomId) => {
          await ctx.rooms.end(room)
          await ctx.rooms.delete(room)
        },
        list: (project: ProjectId) => ctx.rooms.list({ project }),
        open: async (room: RoomId, agent: string, o: { model?: string; effort?: string; name: string }) =>
          (await ctx.rooms.open(room, { agent, ...o, place: { kind: 'tab' } })).terminal,
      },
      limits: newLimits(),
      now: () => Date.now(),
    }

    ctx.commands.register('agent', (call) => run(host, call))
  },
})
