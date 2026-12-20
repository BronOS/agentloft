// Opens its page from the palette, and gives the text a page's "Send to agent" sends when the page gives none.
import { definePlugin } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.actions.on('open', async (_target, from) => {
      await ctx.views.open({ view: 'page', host: 'tab', key: 'page', focus: 'take', ...(from.client ? { client: from.client } : {}) })
    })
    ctx.views.onSendText('page', () => 'text from the backend')
  },
})
