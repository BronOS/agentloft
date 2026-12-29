// The test provider plugin: app scope, provides the `test-echo` service. Public plugin API only.
//
// `echo` answers its arguments with the caller the daemon attested, so a test can check who called across scopes. `front`
// and `signIn` do what a click handed on allows: its own page to the front, and a sign-in at `provider.test`, which a
// test's daemon names. `signIn` answers at once; `provider-probe seen signIn` tells how it ended.
// `provider-probe <verb>` is its own command: `who`, `seen`, `emit <event> <json>`.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { CommandCall, Ctx, From, Json, ProjectId, ViewHandle } from 'agentloft:plugin'

/** The `test-echo` contract, 1.0: each method answers with the caller the daemon attested. */
interface TestEcho {
  echo(args: Json): { args: Json; from: From }
  whoami(args: Json): { plugin: string; from: From }
  /** Opens its page with the focus asked for, or brings the one open to the front. `{ item }`: that item's own page over the
   * window, by its key, opened again each time as a source of Inbox does. */
  front(args: Json): { how: string; from: From }
  signIn(args: Json): { started: true; from: From }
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
    let page: ViewHandle | undefined
    ctx.services.provide<TestEcho>('test-echo', {
      async echo(args: Json, from: From) {
        saw('service:echo', from, args)
        return { args, from }
      },
      async whoami(_args: Json, from: From) {
        saw('service:whoami', from, null)
        return { plugin: ctx.plugin.id, from }
      },
      async front(args: Json, from: From) {
        saw('service:front', from, null)
        const { item } = (args ?? {}) as { item?: string }
        if (item !== undefined) {
          await ctx.views.open({ view: 'front', host: 'overlay', key: item, title: item, project: from.project, focus: 'take' })
          return { how: 'opened', from }
        }
        if (page === undefined) {
          page = await ctx.views.open({ view: 'front', host: 'tab', project: from.project, focus: 'take' })
          page.closed.then(() => (page = undefined))
          return { how: 'opened', from }
        }
        await page.reveal({ client: from.handed })
        return { how: 'revealed', from }
      },
      async signIn(_args: Json, from: From) {
        const provider = {
          authUrl: 'http://provider.test/auth',
          tokenUrl: 'http://provider.test/token',
          clientId: 'client-1',
          scopes: ['mail.read'],
        }
        // Not awaited: the person takes longer than a call may.
        ctx.oauth.authorize(provider).then(
          (token) => saw('signIn', from, { ok: true, token: token.accessToken.length > 0 }),
          (e) => saw('signIn', from, fail(e)),
        )
        return { started: true, from }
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
