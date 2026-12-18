// The test provider plugin: app scope, provides the `test-echo` service. Public plugin API only.
//
// `echo` answers its arguments with the caller the daemon attested, so a test can check who called across scopes.
// `provider-probe <verb>` is its own command: `who`, `seen`, `emit <event> <json>`.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { CommandCall, Ctx, From, Json, ProjectId } from 'agentloft:plugin'

/** The `test-echo` contract, 1.0: each method answers with the caller the daemon attested. */
interface TestEcho {
  echo(args: Json): { args: Json; from: From }
  whoami(args: Json): { plugin: string; from: From }
}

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
    ctx.services.provide<TestEcho>('test-echo', {
      async echo(args: Json, from: From) {
        saw('service:echo', from, args)
        return { args, from }
      },
      async whoami(_args: Json, from: From) {
        saw('service:whoami', from, null)
        return { plugin: ctx.plugin.id, from }
      },
    })

    ctx.commands.register('provider-probe', async (call: CommandCall) => {
      const [verb, ...args] = call.argv
      let out: Record<string, unknown>
      try {
        if (verb === 'who') out = { ok: true, from: call.from, plugin: ctx.plugin, project: ctx.project ?? null }
        else if (verb === 'seen') out = { ok: true, seen: args[0] ? seen.filter((s) => s.kind.startsWith(args[0])) : seen }
        else if (verb === 'emit') {
          // emit <project> <event> <json>: only a provider emits, and the event names a project.
          await ctx.services.emit('test-echo', args[1] ?? 'tick', JSON.parse(args[2] ?? '{}'), { project: args[0] as ProjectId })
          out = { ok: true }
        } else out = { ok: false, error: { code: 'badParams', message: `unknown verb ${verb}` } }
      } catch (e) {
        out = fail(e)
      }
      return { stdout: `${JSON.stringify(out)}\n`, code: out.ok ? 0 : 1 }
    })
  },
})
