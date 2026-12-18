// The test provider plugin: app scope, provides the `test-echo` service. Public plugin API only.
//
// `echo` answers its arguments with the caller the daemon attested, so a test can check who called across scopes.
// `provider-probe <verb>` is its own command: `who`, `seen`, `emit <event> <json>`.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { Ctx, From } from 'agentloft:plugin'

const seen: { kind: string; from: From | null; data: unknown }[] = []
function saw(kind: string, from: From | null, data: unknown) {
  seen.push({ kind, from, data })
  if (seen.length > 200) seen.shift()
}

function fail(e: unknown) {
  if (e instanceof AgentloftError) return { ok: false, error: { code: e.code, reason: e.reason ?? null, message: e.message } }
  return { ok: false, error: { code: 'deno', message: String(e) } }
}

export default definePlugin({
  activate(ctx: Ctx) {
    ctx.services.provide('test-echo', {
      async echo(args: unknown, from: From) {
        saw('service:echo', from, args)
        return { args, from }
      },
      async whoami(_args: unknown, from: From) {
        saw('service:whoami', from, null)
        return { plugin: ctx.plugin.id, from }
      },
    })

    ctx.commands.register('provider-probe', async (call: any) => {
      const [verb, ...args] = call.argv as string[]
      let out: Record<string, unknown>
      try {
        if (verb === 'who') out = { ok: true, from: call.from, plugin: ctx.plugin, project: (ctx as any).project ?? null }
        else if (verb === 'seen') out = { ok: true, seen: args[0] ? seen.filter((s) => s.kind.startsWith(args[0])) : seen }
        else if (verb === 'emit') {
          // emit <project> <event> <json>: only a provider emits, and the event names a project.
          await ctx.services.emit('test-echo', args[1] ?? 'tick', JSON.parse(args[2] ?? '{}'), { project: args[0] } as any)
          out = { ok: true }
        } else out = { ok: false, error: { code: 'badParams', message: `unknown verb ${verb}` } }
      } catch (e) {
        out = fail(e)
      }
      return { stdout: `${JSON.stringify(out)}\n`, code: out.ok ? 0 : 1 }
    })
  },
})
