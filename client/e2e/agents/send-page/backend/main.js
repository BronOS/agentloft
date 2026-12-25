// Opens its page from the palette, as a tab or over the window, and gives the text a page's "Send to agent" sends when the page gives none.
import { definePlugin } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.actions.on('open', async (_target, from) => {
      await ctx.views.open({ view: 'page', host: 'tab', key: 'page', focus: 'take', ...(from.client ? { client: from.client } : {}) })
    })
    ctx.actions.on('over', async (_target, from) => {
      await ctx.views.open({ view: 'page', host: 'overlay', key: 'over', focus: 'take', ...(from.client ? { client: from.client } : {}) })
    })
    ctx.actions.on('mail', async (_target, from) => {
      await ctx.views.open({ view: 'page', host: 'overlay', key: 'mail', focus: 'take', sendTo: { newTab: { agent: 'qa' }, typed: 'Please answer this mail.' }, ...(from.client ? { client: from.client } : {}) })
    })
    ctx.actions.on('follow', async (_target, from) => {
      // The newest QA agent, and a page of its own: a test's earlier page follows the agent it was opened for.
      const running = (await ctx.agents.list({ project: from.project })).filter((a) => a.agent === 'qa').toSorted((a, b) => b.terminal - a.terminal)[0]
      if (!running) return
      await ctx.views.open({ view: 'page', host: 'overlay', key: `follow-${running.terminal}`, focus: 'take', sendTo: { terminal: running.terminal }, ...(from.client ? { client: from.client } : {}) })
    })
    ctx.views.onSendText('page', () => 'text from the backend')
  },
})
