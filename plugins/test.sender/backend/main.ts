// The test sender: a project plugin that sends text to agents. Its command `qa-send <terminal> <text> [wait=<ms>]`
// sends with `ctx.agents.send` (an agent runs it from its terminal: another agent through a plugin's command); its
// panel's "Send to agent" buttons open core's popover, with the text or without it (then `onSendText` gives it). Every
// outcome it hears is kept: `qa-send outcomes`. The palette's "Open the sender panel" opens the panel as a tab, and
// "Open a made-up mail" opens it as an overlay whose header sends to a new QA tab by default (`qa-send sendto <json>`
// changes that default, `null` clears it), as a mail plugin would. Written only against the public plugin API.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { CommandCall, Ctx, SendHandle, SendOutcome, SendTo, TerminalId, ViewHandle } from 'agentloft:plugin'

type Out = Record<string, unknown>

function fail(e: unknown): Out {
  if (e instanceof AgentloftError) return { ok: false, error: { code: e.code, reason: e.reason ?? null, message: e.message } }
  return { ok: false, error: { code: 'deno', message: String(e instanceof Error ? e.message : e) } }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export default definePlugin({
  activate(ctx: Ctx) {
    const outcomes: { via: string; outcome: SendOutcome; from?: unknown }[] = []
    const handles = new Map<string, SendHandle>()
    // The text the panel's "Send to agent" without text sends; set with `qa-send text <text>`.
    let panelText = 'from the sender panel'

    // From the palette: the panel as a tab of the window that asked.
    ctx.actions.on('open', async (_target, from) => {
      await ctx.views.open({ view: 'panel', host: 'tab', key: 'panel', focus: 'take', ...(from.client ? { client: from.client } : {}) })
    })
    // From the palette: a made-up mail as an overlay, its notes going to a new tab of the test agent by default.
    let mail: ViewHandle | undefined
    ctx.actions.on('mail', async (_target, from) => {
      mail = await ctx.views.open({
        view: 'panel',
        host: 'overlay',
        key: 'mail',
        title: 'Deploy window moved to Thursday',
        focus: 'take',
        sendTo: { newTab: { agent: 'qa' } },
        ...(from.client ? { client: from.client } : {}),
      })
    })
    ctx.agents.onSendOutcome((o) => outcomes.push({ via: 'onSendOutcome', outcome: o }))
    ctx.views.onSendOutcome('panel', (o) => outcomes.push({ via: 'views.onSendOutcome', outcome: o }))
    ctx.views.onSendText('panel', (req) => {
      outcomes.push({ via: 'onSendText', outcome: req as unknown as SendOutcome })
      return panelText
    })
    ctx.views.onMessage('panel', (msg, instance) => {
      // The page reports what its own sendToAgent call came to (resolved, or rejected with a code).
      outcomes.push({ via: 'page', outcome: msg as unknown as SendOutcome, from: instance.from })
    })

    ctx.commands.register('qa-send', async (call: CommandCall): Promise<{ stdout: string; code: number }> => {
      const [first = '', ...rest] = call.argv
      let out: Out
      try {
        if (first === 'outcomes') out = { ok: true, outcomes }
        else if (first === 'text') {
          panelText = rest.join(' ')
          out = { ok: true }
        } else if (first === 'sendto') {
          if (!mail) throw new AgentloftError('badParams', 'open the mail first')
          await mail.setSendTo(JSON.parse(rest[0] ?? 'null') as SendTo | null)
          out = { ok: true }
        } else if (first === 'cancel') {
          const h = handles.get(rest[0] ?? '')
          if (!h) throw new AgentloftError('badParams', `no send ${rest[0]}`)
          await h.cancel()
          out = { ok: true }
        } else {
          const [text = '', ...more] = rest
          const waitArg = more.find((a) => a.startsWith('wait='))
          const wait = waitArg ? Number(waitArg.slice(5)) : 0
          const h = await ctx.agents.send(Number(first) as TerminalId, text)
          handles.set(h.id, h)
          h.outcome.then((o) => outcomes.push({ via: 'handle', outcome: o }))
          const outcome = wait ? await Promise.race([h.outcome, sleep(wait).then(() => null)]) : null
          out = { ok: true, id: h.id, outcome, from: call.from }
        }
      } catch (e) {
        out = fail(e)
      }
      return { stdout: `${JSON.stringify(out)}\n`, code: out.ok ? 0 : 1 }
    })
  },
})
