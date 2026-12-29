// Gmail: a source for Inbox. The sign-in with its settings page, the feed, and the view of one conversation. Only the public
// plugin API. account.js has the sign-in, source.js the list and the feed, mails.js what is open; http.js is the only way to
// Gmail, google.js the only file that knows the network, and pictures on the web come from the daemon (`fetchPublic`, here).

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { ActionTarget, BlobRef, Ctx, ErrorCode, From, Json, PlacementId, ProjectId, ViewHandle, ViewHost, ViewInstance } from 'agentloft:plugin'
import { Account } from './account.js'
import { Time } from './limit.js'
import { Mails } from './mails.js'
import { cut, isId } from './model.js'
import { Source } from './source.js'

const VIEW = 'account'
const MAIL = 'mail'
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
        mails.accountChanged()
        tell()
        nameless()
      },
      held: (ms: number) => source.hold(ms),
    })
    const refusal = (code: string, message: string, more?: object) => new AgentloftError(code as ErrorCode, message, more)
    const time = new Time()
    const mails: Mails = new Mails({
      account,
      source: () => source,
      time,
      fetchPublic: (url: string, options: object) => ctx.net.fetchPublic(url, options),
      put: (bytes: Uint8Array, type: string): Promise<BlobRef> => ctx.blobs.put(bytes, { type }),
      label: (placement: number, { read, busy, off }: { read: boolean; busy: boolean; off: boolean }) => {
        const target = { view: placement as PlacementId }
        // Its view may be closed by now.
        ctx.actions.update('read', { target, label: read ? 'Mark unread' : 'Mark read', busy, disabled: off }).catch(() => {})
        ctx.actions.update('web', { target, disabled: off }).catch(() => {})
      },
    })
    const source: Source = new Source({
      account,
      mails,
      storage: ctx.storage.app,
      emit: (project: string, event: string, data: object) => ctx.services.emit(FEED, event, data as Json, { project: project as ProjectId }),
      time,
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

    /** Whose mail the views there are were opened with. `undefined`: not known yet. */
    let named = account.owner
    /** Without the account a title of its mail is gone too: from the tabs, the headers and what is kept of them. */
    const nameless = async () => {
      const { owner } = account
      if (owner === undefined || owner === named) return
      const before = named
      named = owner
      if (owner !== null && before === undefined) return
      for (const view of await ctx.views.list({ view: MAIL }).catch(() => [])) {
        view.setTitle('Mail').catch(() => {})
        view.setMeta(null).catch(() => {})
      }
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
    const owners = (from: From) => {
      if (from.guest !== undefined || from.principal.kind === 'guest') throw refusal('refused', 'Mail is the owner’s alone.')
    }
    const mine = <A, R>(answer: (args: A, from: From) => R) => (args: A, from: From) => {
      owners(from)
      return answer(args, from)
    }

    /** Opens a conversation of the list in its view, or finds that view. For a click handed on, so nothing is waited for before. */
    const open = async (args: Json, from: From): Promise<null> => {
      const { id, where, agent } = (args ?? {}) as Record<string, unknown>
      if (typeof id !== 'string' || (where !== 'overlay' && where !== 'tab') || (agent !== undefined && agent !== null && typeof agent !== 'string')) {
        throw refusal('badParams', 'open takes an item’s id, where (overlay or tab) and an agent or null')
      }
      const item = isId(id) ? source.item(id) : undefined
      if (!item) throw refusal('notFound', 'It is no longer in the list.')
      const options = {
        view: MAIL,
        host: where as ViewHost,
        key: id,
        title: cut(item.title, 80),
        params: { thread: id, account: account.owner ?? null },
        focus: 'take' as const,
        project: from.project,
      }
      const plainly = () => ctx.views.open(options)
      const view = await (agent ? ctx.views.open({ ...options, sendTo: { newTab: { agent } } }).catch((e) => {
        // Not offered in this project: the person picks one at Send. What is about the view itself fails once more.
        if (e?.code !== 'refused' && e?.code !== 'badParams' && e?.code !== 'notFound') throw e
        return plainly()
      }) : plainly())
      mails.open(id, item.read)
      // One that was there may have lost it when its account was signed out.
      view.setTitle(options.title).catch(() => {})
      const who = item.from?.name ?? item.from?.address
      if (who) view.setMeta(cut(who, 120)).catch(() => {})
      return null
    }
    /** The view a button of its header was pressed on. */
    const viewAt = async (target: ActionTarget, from: From): Promise<ViewHandle | undefined> => {
      owners(from)
      const views = await ctx.views.list({ view: MAIL, project: from.project })
      return views.find((v) => 'view' in target && v.placement === target.view)
    }

    ctx.views.onMessage(MAIL, (message: Json, page: ViewInstance): Json => {
      owners(page.from)
      const m = (message ?? {}) as Record<string, unknown>
      const { thread, id } = m
      if (!isId(thread)) return null
      if (m.do === 'hello') return mails.hello(page, thread, m.account) as Json
      if (m.do === 'again') mails.again(thread)
      else if (m.do === 'body') return mails.body(thread, id) as Json
      else if (m.do === 'own') void mails.own(thread, id)
      else if (m.do === 'show') void mails.show(thread, id)
      return null
    })
    ctx.views.onItemText(MAIL, ({ key, from }) => {
      owners(from)
      return mails.text(key)
    })
    ctx.actions.on('read', async (target, from) => {
      const view = await viewAt(target, from)
      if (!view?.key) return
      const read = await mails.mark(view.key)
      // Read is done with, as in the list. In a tab it stays: there the person closes what they are done with.
      if (read && view.host === 'overlay') await view.close()
    })
    ctx.actions.on('web', async (target, from) => {
      const view = await viewAt(target, from)
      if (!view?.key || from.client === undefined || !mails.holds(view.key)) return
      // Which of the accounts in the browser is meant, only its address says.
      const who = account.status().email
      await ctx.links.open(`https://mail.google.com/mail/${who ? `?authuser=${encodeURIComponent(who)}` : ''}#all/${view.key}`, { client: from.client })
    })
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
      open: mine(open),
    })

    await ctx.views.watch(VIEW, (list) => {
      pages = list
    })
    await ctx.views.watch(MAIL, (list) => mails.pagesAre(list))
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
