// Gmail: a source for Inbox. The sign-in with its settings page, and the feed; how one mail is shown follows. Only the public
// plugin API. account.js has the sign-in, source.js the list and the feed, http.js is the only way to Gmail, google.js the only
// file that knows the network.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { Ctx, ErrorCode, From, Json, ProjectId, ViewInstance } from 'agentloft:plugin'
import { Account } from './account.js'
import { Time } from './limit.js'
import { Source } from './source.js'

const VIEW = 'account'
const FEED = 'inbox-feed'

let stop: (() => Promise<void>) | undefined

export default definePlugin({
  async activate(ctx: Ctx) {
    let pages: readonly ViewInstance[] = []
    const account = new Account({
      oauth: ctx.oauth,
      secrets: ctx.secrets,
      storage: ctx.storage.app,
      settings: ctx.settings,
      changed: () => {
        source.accountChanged()
        tell()
      },
      held: (ms: number) => source.hold(ms),
    })
    const refusal = (code: string, message: string, more?: object) => new AgentloftError(code as ErrorCode, message, more)
    const source = new Source({
      account,
      storage: ctx.storage.app,
      emit: (project: string, event: string, data: object) => ctx.services.emit(FEED, event, data as Json, { project: project as ProjectId }),
      time: new Time(),
      warn: (what: string) => ctx.log.warn(what),
      changed: () => tell(),
      refusal,
    })
    /** What the page shows: the account's problem, or else why no mail comes. */
    const status = () => {
      const s = account.status()
      const here = s.state === 'signedIn' ? source.problem : null
      return { ...s, problem: s.problem && s.problem.why !== here?.why ? s.problem : here }
    }
    const tell = () => {
      for (const p of pages) p.post({ account: status() }).catch(() => {})
    }

    ctx.views.onMessage(VIEW, async (message: Json) => {
      const ask = (message as { do?: unknown } | null)?.do
      // Inside the handler: the daemon opens Google's page for the click behind this call.
      if (ask === 'signIn') await account.signIn()
      else if (ask === 'cancel') account.cancel()
      else if (ask === 'signOut') await account.signOut()
      else if (ask === 'check') await account.check()
      else if (ask === 'recheck') {
        await account.check()
        source.again()
      } else if (ask === 'look') await account.look()
      return { account: status() }
    })

    /** A guest's act has no business with the person's mail, whichever plugin it came through. */
    const mine = <A, R>(answer: (args: A) => R) => (args: A, from: From) => {
      if (from.guest !== undefined || from.principal.kind === 'guest') throw refusal('refused', 'Mail is the owner’s alone.')
      return answer(args)
    }
    // docs/plugins/inbox-feed.md
    ctx.services.provide(FEED, {
      describe: mine(() => source.describe() as Json),
      snapshot: mine((args: Json) => source.snapshot(args) as Json),
      setRead: mine(async (args: Json) => (await source.setRead(args)) as Json),
      content: mine(async (args: Json) => (await source.content(args)) as Json),
      // Inside the handler, for the click handed on. How it ends is a `sync`.
      signIn: mine(async () => {
        const { started } = await account.signIn()
        return { started, state: source.snapshot({}).state } as Json
      }),
      open: mine((): Json => {
        throw refusal('unavailable', 'This version of Gmail cannot show a mail yet.', { reason: 'notBuilt' })
      }),
    })

    await ctx.views.watch(VIEW, (list) => {
      pages = list
    })
    await ctx.settings.watch((values) => {
      account.settings(values)
      source.settings(values)
    })
    await account.start()
    await source.start()
    await ctx.projects.watch((list) => source.projects(list.map((p) => p.id)))
    stop = () => source.stop()
    // Not waited for: Google may be slow, or out of reach.
    void account.check()
  },
  async deactivate() {
    await stop?.()
  },
})
