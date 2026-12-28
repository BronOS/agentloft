// Gmail: a source for Inbox. So far the sign-in and its settings page; the feed and one mail follow. Only the public plugin
// API. account.js has the sign-in, http.js is the only way to Gmail, google.js the only file that knows the network.

import { definePlugin } from 'agentloft:plugin'
import type { Ctx, Json, ViewInstance } from 'agentloft:plugin'
import { Account } from './account.js'

const VIEW = 'account'

export default definePlugin({
  async activate(ctx: Ctx) {
    let pages: readonly ViewInstance[] = []
    const account = new Account({
      oauth: ctx.oauth,
      secrets: ctx.secrets,
      storage: ctx.storage.app,
      settings: ctx.settings,
      changed: () => {
        for (const p of pages) p.post({ account: account.status() }).catch(() => {})
      },
    })

    ctx.views.onMessage(VIEW, async (message: Json) => {
      const ask = (message as { do?: unknown } | null)?.do
      // Inside the handler: the daemon opens Google's page for the click behind this call.
      if (ask === 'signIn') await account.signIn()
      else if (ask === 'cancel') account.cancel()
      else if (ask === 'signOut') await account.signOut()
      else if (ask === 'check') await account.check()
      else if (ask === 'look') await account.look()
      return { account: account.status() }
    })
    await ctx.views.watch(VIEW, (list) => {
      pages = list
    })
    await ctx.settings.watch((values) => account.settings(values))
    await account.start()
    // Not waited for: Google may be slow, or out of reach.
    void account.check()
  },
})
