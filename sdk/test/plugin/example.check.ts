// Compile-time checks of the plugin API as an author writes it: this file is type-checked, never run. A change that
// breaks it breaks plugins.

import {
  AgentloftError,
  definePlugin,
  type ActionTarget,
  type Ctx,
  type FileOpener,
  type Json,
  type ViewInstance,
} from '@agentloft/sdk/plugin/index.ts'

interface Echo {
  say(args: { text: string }): { said: string }
}

export default definePlugin({
  async activate(ctx: Ctx) {
    ctx.log.info('starting', { version: ctx.plugin.version })
    const project = ctx.project?.id

    ctx.views.onMessage('panel', async (message: Json, instance: ViewInstance) => {
      if (instance.from.principal.kind === 'guest') return { readOnly: true }
      const settings = await ctx.settings.get(project === undefined ? {} : { project })
      return { greeting: settings['greeting'] ?? 'hello' }
    })

    ctx.actions.on('ping', async (target: ActionTarget, from) => {
      if ('terminal' in target) ctx.log.debug('pinged on a terminal', { terminal: target.terminal })
      const store = ctx.storage.project()
      const entry = await store.get('pings')
      const count = typeof entry?.value === 'number' ? entry.value : 0
      await store.set('pings', count + 1, entry === null ? { ifRevision: null } : { ifRevision: entry.revision })
      await ctx.notify(`Pinged by ${from.principal.kind}`, { level: 'info' })
    })

    ctx.commands.register('probe', ({ argv, from }) => {
      if (argv[0] === 'status') return { stdout: `ok for ${from.principal.kind}\n` }
      return { stderr: 'usage: aloft probe status\n', code: 2 }
    })

    await ctx.timers.every('poll', 300, async () => {
      const shown = (await ctx.projects.list()).filter((p) => p.shown)
      ctx.log.info('poll', { shown: shown.length })
    })

    const echo = ctx.services.use<Echo>('test-echo')
    const answer: { said: string } = await echo.say({ text: 'hi' }, { timeoutMs: 2000 })
    ctx.log.info(answer.said)

    ctx.services.provide<Echo>('test-echo', { say: ({ text }, from) => ({ said: `${text} to ${from.principal.kind}` }) })
    // Untyped: any method, JSON in and out.
    ctx.services.provide('loose', { ping: (args, from) => ({ args, by: from.principal.kind, chain: from.chain ?? null }) })

    const opener = ctx.services.use<FileOpener>('file-opener')
    if ((await ctx.services.available('file-opener')) !== null) await opener.open({ path: 'README.md', line: 1 })

    try {
      const view = await ctx.views.open({ view: 'panel', host: 'overlay', key: 'probe', focus: 'mark' })
      void view.closed.then(({ how }) => ctx.log.info('closed', { how }))
      await view.setBadge(3)
    } catch (e) {
      if (AgentloftError.is(e) && e.code === 'limited') ctx.log.warn('too many overlays', { retryMs: e.retryMs ?? null })
      else throw e
    }

    const read = await ctx.files.read('package.json', { maxBytes: 65536 })
    const text = new TextDecoder().decode(read.bytes)
    await ctx.files.write('out/copy.json', text, { root: { setting: 'exportDir' }, ifRevision: null })

    const child = await ctx.processes.spawn(['git', 'status'], { cwd: { path: '.' } })
    const status = await child.status
    if (status.code !== 0) throw new AgentloftError('failed', 'git status failed', { reason: 'git' })

    const hold = await ctx.lifecycle.hold('syncing')
    hold.dispose()

    const watch = await ctx.storage.app.watch((event) => {
      if (event.kind === 'snapshot') ctx.log.debug('keys', { n: event.keys.length })
      else ctx.log.debug('changed', { key: event.key, gone: event.revision === undefined })
    }, { prefix: 'cache/' })
    using _ = watch
  },
  async deactivate(reason, signal) {
    if (reason === 'idle' && !signal.aborted) return
  },
  check: () => ({ ok: true, message: 'Signed in' }),
  setup: (stepId) => {
    if (stepId !== 'sign-in') throw new AgentloftError('badParams', `no step "${stepId}"`)
  },
})
