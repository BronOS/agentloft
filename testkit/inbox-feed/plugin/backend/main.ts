// The least that opens an item of a source as Inbox does (docs/plugins/inbox-feed.md): its page has the list, and a press there is
// handed on to the source's `open` or `signIn`. What the source answers goes back to the page.

import { definePlugin } from 'agentloft:plugin'
import type { Ctx, Json, PluginId } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx: Ctx) {
    ctx.commands.register('qa-inbox', async () => {
      await ctx.views.open({ view: 'list', host: 'tab', key: 'list', focus: 'take' })
      return { stdout: '{"ok":true}\n', code: 0 }
    })
    ctx.views.onMessage('list', async (message: Json) => {
      const { method, args, hand, to = 'agentloft.gmail' } = message as { method: string; args?: Json; hand?: boolean; to?: string }
      try {
        const feed = ctx.services.use('inbox-feed', { project: ctx.project?.id, to: to as PluginId })
        return { ok: (await feed[method]!(args ?? {}, hand ? { hand } : {})) as Json }
      } catch (e) {
        const { code, reason, message } = e as { code?: string; reason?: string; message?: string }
        return { error: { code: code ?? null, reason: reason ?? null, message: message ?? '' } }
      }
    })
  },
})
