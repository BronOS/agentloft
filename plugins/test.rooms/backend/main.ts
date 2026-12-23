// The rooms probe: `qa-rooms <method> '[args]'` calls that `ctx.rooms` method and prints its answer; `docs.<method>`
// takes the room first. The project of a method that names one is the command's own. Written only against the public
// plugin API.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { Ctx, ProjectId, RoomId, RoomOpenOptions } from 'agentloft:plugin'

type Any = (...args: unknown[]) => Promise<unknown>

export default definePlugin({
  activate(ctx: Ctx) {
    const call = async (method: string, args: unknown[], project?: ProjectId): Promise<unknown> => {
      if (method.startsWith('docs.')) {
        const [room, ...rest] = args
        return (ctx.rooms.docs(room as RoomId) as unknown as Record<string, Any>)[method.slice(5)]!(...rest)
      }
      if (method === 'create') return ctx.rooms.create({ project, title: String(args[0]) })
      if (method === 'list') return ctx.rooms.list({ project })
      // A handle's `ended` is a promise: only the terminal is printed.
      if (method === 'open') return (await ctx.rooms.open(args[0] as RoomId, args[1] as RoomOpenOptions)).terminal
      return (ctx.rooms as unknown as Record<string, Any>)[method]!(...args)
    }
    ctx.commands.register('qa-rooms', async ({ argv, from }) => {
      const [method = 'list', args = '[]'] = argv
      try {
        const value = await call(method, JSON.parse(args), from.project)
        return { stdout: `${JSON.stringify({ ok: true, value: value ?? null })}\n`, code: 0 }
      } catch (e) {
        const error = e instanceof AgentloftError
          ? { code: e.code, message: e.message }
          : { code: 'plugin', message: String(e) }
        return { stdout: `${JSON.stringify({ ok: false, error })}\n`, code: 1 }
      }
    })
  },
})
