// The backend against a fake ctx, with Google's stand-in in the place of backend/google.js (import_map.json): what the page
// asks and is told. Deno runs it (the node tests in test/ cannot import `agentloft:plugin`). From the plugin's folder, with
// the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json
//   --allow-read=.,../../sdk,../../testkit/google deno-test/

import plugin from '../backend/main.ts'
import { SCOPE } from '../backend/account.js'
import { API, AUTH_URL, send } from '../backend/google.js'
import { call } from '../backend/http.js'

function assertEquals(got: unknown, want: unknown) {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)]
  if (a !== b) throw new Error(`got ${a}, want ${b}`)
}

// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Handler = (...args: any[]) => any

const ID = '4821-harbor.apps.googleusercontent.com'
const token = (accessToken: string) => ({
  grant: 'G-1',
  accessToken,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  grantedScopes: [SCOPE],
})

const OWNER = { principal: { kind: 'device' }, client: 7, project: 'p1' }

/** A ctx that keeps its handlers, so a test can play the page and the host. */
async function started(kept: Record<string, string> = {}) {
  const on: Record<string, Handler> = {}
  const posted: unknown[] = []
  const secrets = new Map(Object.entries(kept))
  const marks = new Map<string, unknown>()
  const asked: { provider: { authUrl: string }; done: (t: unknown) => void }[] = []
  const reg = { dispose() {} }
  let service: Record<string, Handler> = {}
  let settings: Record<string, unknown> = { clientId: ID, from: 'inbox', label: '', days: '7', minutes: 2, fullText: true }
  let onSettings: Handler = () => {}
  const logged: string[] = []
  /** The views opened, the buttons' states, and what was opened in the browser. */
  const views: { options: Record<string, unknown>; placement: number; title?: string; meta?: string | null; closed?: boolean }[] = []
  /** What is said of a view after it was opened. */
  const says = (v: (typeof views)[number]) => ({ setTitle: (t: string) => ((v.title = t), Promise.resolve()), setMeta: (m: string | null) => ((v.meta = m), Promise.resolve()) })
  const buttons: { label: string; busy: boolean; view: number }[] = []
  const links: { url: string; client: unknown }[] = []
  let refuseAgent = false
  const events: { project: string; event: string; data: { state?: { state: string } } }[] = []
  const ctx = {
    secrets: {
      get: (k: string) => Promise.resolve(secrets.get(k) ?? null),
      set: (k: string, v: string) => (secrets.set(k, v), Promise.resolve()),
      delete: (k: string) => (secrets.delete(k), Promise.resolve()),
    },
    storage: {
      app: {
        get: (k: string) => Promise.resolve(marks.has(k) ? { value: marks.get(k), revision: 1 } : null),
        set: (k: string, v: unknown) => (marks.set(k, v), Promise.resolve()),
        delete: (k: string) => (marks.delete(k), Promise.resolve()),
        list: ({ prefix }: { prefix: string }) =>
          Promise.resolve({ keys: [...marks.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, revision: 1 })) }),
      },
    },
    services: {
      provide: (name: string, impl: Record<string, Handler>) => ((service = impl), assertEquals(name, 'inbox-feed'), reg),
      // deno-lint-ignore no-explicit-any -- whatever the plugin sends
      emit: (_: string, event: string, data: any, { project }: { project: string }) => (events.push({ project, event, data }), Promise.resolve()),
    },
    projects: { watch: (h: Handler) => (h([{ id: 'p1' }, { id: 'p2' }]), Promise.resolve(reg)) },
    log: { warn: (line: string) => void logged.push(line) },
    settings: {
      get: () => Promise.resolve(settings),
      secret: () => Promise.resolve('GOCSPX-made-up'),
      watch: (h: Handler) => ((onSettings = h), h(settings), Promise.resolve(reg)),
    },
    oauth: {
      authorize: (provider: { authUrl: string }) => new Promise((done) => asked.push({ provider, done })),
      refresh: () => Promise.resolve(token('AT-2')),
      forget: () => Promise.resolve(),
    },
    net: { fetchPublic: () => Promise.reject(new Error('not in this test')) },
    blobs: { put: () => Promise.resolve({ $blob: 'b' }) },
    links: { open: (url: string, { client }: { client: unknown }) => (links.push({ url, client }), Promise.resolve()) },
    actions: {
      on: (id: string, h: Handler) => ((on[`action ${id}`] = h), reg),
      update: (id: string, { target, label, busy }: { target: { view: number }; label: string; busy: boolean }) => {
        if (id === 'read') buttons.push({ label, busy, view: target.view })
        return Promise.resolve()
      },
    },
    views: {
      open: (options: Record<string, unknown>) => {
        if (refuseAgent && options.sendTo) return Promise.reject(Object.assign(new Error('no such agent'), { code: 'refused' }))
        const v = { options, placement: views.length + 1 } as (typeof views)[number]
        views.push(v)
        return Promise.resolve({ placement: v.placement, ...says(v) })
      },
      list: () =>
        Promise.resolve(views.filter((v) => !v.closed).map((v) => ({ placement: v.placement, key: v.options.key, host: v.options.host, ...says(v), close: () => ((v.closed = true), Promise.resolve()) }))),
      onItemText: (view: string, h: Handler) => ((on[`text ${view}`] = h), reg),
      onMessage: (view: string, h: Handler) => ((on[view] = h), reg),
      watch: (view: string, h: Handler) => (view === 'mail' ? ((on.pages = h), h([])) : h([{ post: (m: unknown) => (posted.push(m), Promise.resolve()) }]), Promise.resolve(reg)),
    },
  }
  // deno-lint-ignore no-explicit-any -- a fake of the parts it uses
  await plugin.activate(ctx as any)
  return {
    ask: (m: unknown) => on.account!(m),
    posted,
    views,
    buttons,
    links,
    /** The agents there are, or none that is offered. */
    noAgent: () => (refuseAgent = true),
    /** What the mail's page, its header's buttons and core ask. */
    mail: (m: unknown, page: object) => on.mail!(m, page),
    press: (id: string, view: number, from: object = OWNER) => on[`action ${id}`]!({ view }, from),
    text: (key: string, from: object = OWNER) => on['text mail']!({ key, placement: 1, from }),
    pages: (list: object[]) => on.pages!(list),
    secrets,
    asked,
    marks,
    events,
    logged,
    /** A call of Inbox's. */
    call: (method: string, args: unknown = {}, from: object = { principal: { kind: 'plugin', plugin: 'agentloft.inbox' } }) => Promise.resolve().then(() => service[method]!(args, from)),
    set: (more: object) => onSettings(settings = { ...settings, ...more }),
  }
}
const listed = (p: { call: (method: string) => Promise<{ total: number; state: { state: string; text: string } }> }) => p.call('snapshot')
const KEPT = { account: JSON.stringify({ clientId: ID, grant: 'G-1' }) }
/** Until it is so. The stand-in reads a file for each answer, and how long that takes is this computer's business. */
async function until(what: string, so: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((go) => setTimeout(go, 2))) if (await so()) return
  throw new Error(`never: ${what}`)
}

Deno.test('the stand-in has the exports of the real one', async () => {
  assertEquals([API, AUTH_URL.startsWith('http://accounts.google.com/')], ['https://gmail.googleapis.com', true])
  // By its address, past the import map.
  const real = await Deno.readTextFile(new URL('../backend/google.js', import.meta.url))
  const standIn = await import('../backend/google.js')
  const names = [...real.matchAll(/^export const (\w+)/gm)].map((m) => m[1]).sort()
  assertEquals(Object.keys(standIn).sort(), names)
})

Deno.test('Sign in answers at once, and the page is told when it is done', async () => {
  const p = await started()
  const { account } = await p.ask({ do: 'signIn' })
  assertEquals([account.state, p.asked.length], ['waiting', 1])
  p.asked[0]!.done(token('AT-1'))
  await until('signed in, with a list', async () => (await listed(p)).state.state === 'ok' && (await listed(p)).total > 0)
  assertEquals(p.posted.at(-1), { account: { state: 'signedIn', email: 'sam@harbor.example', hasClient: true, problem: null } })
  assertEquals((await p.ask({ do: 'signOut' })).account.state, 'signedOut')
  assertEquals(p.secrets.size, 0)
})

Deno.test('a sign-in kept from before is looked at when the backend starts', async () => {
  const p = await started({ account: JSON.stringify({ clientId: ID, grant: 'G-1' }) })
  await until('the address is known', async () => (await p.ask({ do: 'look' })).account.email === 'sam@harbor.example')
})

Deno.test('a message that asks nothing it knows changes nothing', async () => {
  const p = await started()
  for (const m of [null, 'signIn', ['signIn'], {}, { do: 'delete' }, { do: { signIn: true } }]) {
    assertEquals((await p.ask(m)).account.state, 'signedOut')
  }
  assertEquals(p.asked.length, 0)
})

Deno.test('the read mark goes to the thread, and a thread that is gone says so', async () => {
  const labels = async () => {
    const headers = { authorization: 'Bearer AT-1' }
    const res = await send(`${API}/gmail/v1/users/me/threads/18f0a1`, { method: 'GET', headers })
    return (await res.json()).messages.map((m: { labelIds: string[] }) => m.labelIds.includes('UNREAD'))
  }
  assertEquals(await labels(), [false, true])
  await call('setUnread', { thread: '18f0a1', unread: false }, { token: 'AT-1' })
  assertEquals(await labels(), [false, false])
  await call('setUnread', { thread: '18f0a1', unread: true }, { token: 'AT-1' })
  assertEquals(await labels(), [true, true])
  const gone = await call('setUnread', { thread: 'gone', unread: true }, { token: 'AT-1' }).catch((e) => e)
  assertEquals(gone.kind, 'notFound')
})

Deno.test('Inbox takes the list, marks and reads a mail, and hears of it in every project', async () => {
  const p = await started(KEPT)
  await until('the list is read', async () => (await listed(p)).total === 3 && (await listed(p)).state.text === '')
  const page = await p.call('snapshot')
  assertEquals(page.items.map((i: { title: string }) => i.title), ['Your invoice for December', 'Re: The deploy is off until Monday', 'Lunch'])
  assertEquals([page.total, page.state.state], [3, 'ok'])
  assertEquals([...new Set(p.events.map((e) => e.project))].sort(), ['p1', 'p2'])
  assertEquals(await p.call('describe'), { name: 'Gmail', scope: 'Inbox, last 7 days', gives: 'items', can: ['open', 'setRead', 'content', 'signIn'] })
  const { id, rev } = page.items[1]
  assertEquals((await p.call('content', { id, rev })).parts.length, 2)
  const told = p.events.length
  assertEquals(await p.call('setRead', { ids: [id], read: !page.items[1].read }), { done: [id], refused: [] })
  await until('both projects heard', () => p.events.length >= told + 2)
  assertEquals(p.events.slice(told).map((e) => e.event), ['items', 'items'])
  await plugin.deactivate?.()
  // What is kept has no text of a mail.
  assertEquals([p.marks.has('list'), JSON.stringify([...p.marks.values()]).includes('look at the retry')], [true, false])
  assertEquals(p.logged, [])
  assertEquals((await p.ask({ do: 'signOut' })).account.state, 'signedOut')
  assertEquals((await p.call('snapshot')).total, 0)
  await until('nothing is kept', () => ![...p.marks.keys()].some((k) => k === 'list' || k.startsWith('part/')))
})

Deno.test('a label that is missing is on the settings page and in the state', async () => {
  const p = await started(KEPT)
  p.set({ from: 'label', label: 'Wrok' })
  await until('it is said', async () => (await p.ask({ do: 'look' })).account.problem?.title === 'Gmail has no label “Wrok”')
  assertEquals((await p.call('snapshot')).state.text, 'Gmail has no label “Wrok”')
  p.set({ label: 'work/clients' })
  await until('its list', async () => (await listed(p)).total === 1)
  assertEquals([(await p.ask({ do: 'look' })).account.problem, (await p.call('snapshot')).total], [null, 1])
})

Deno.test('a guest gets nothing, whichever plugin the call came through', async () => {
  const p = await started(KEPT)
  for (const from of [{ principal: { kind: 'plugin', plugin: 'agentloft.inbox' }, guest: 'read' }, { principal: { kind: 'guest' } }]) {
    for (const method of ['describe', 'snapshot', 'setRead', 'content', 'signIn', 'open']) {
      assertEquals((await p.call(method, {}, from).catch((e) => e)).code, 'refused')
    }
  }
  for (const from of [{ principal: { kind: 'guest' } }, { principal: { kind: 'device' }, guest: 'read' }]) {
    const page = { instance: 'i', placement: 1, from, post: () => Promise.resolve() }
    for (const ask of [() => p.mail({ do: 'hello', thread: '18f0a1' }, page), () => p.text('18f0a1', from), () => p.press('read', 1, from), () => p.press('web', 1, from)]) {
      assertEquals((await Promise.resolve().then(ask).catch((e) => e)).code, 'refused')
    }
  }
  assertEquals([p.asked.length, p.views.length, p.links.length], [0, 0, 0])
})

Deno.test('open: one view for a conversation, with the agent asked for or the person’s pick; its page, its buttons and its text', async () => {
  const p = await started(KEPT)
  await until('the list is read', async () => (await listed(p)).total === 3)
  const bad = [null, {}, { id: 7, where: 'tab', agent: null }, { id: '18f0a1', where: 'zone', agent: null }, { id: '18f0a1', where: 'tab', agent: 7 }]
  for (const args of bad) assertEquals((await p.call('open', args).catch((e) => e)).code, 'badParams')
  for (const id of ['../x', 'ffff', '']) assertEquals((await p.call('open', { id, where: 'tab', agent: null }).catch((e) => e)).code, 'notFound')
  assertEquals(p.views.length, 0)
  // An earlier test may have read it.
  await p.call('setRead', { ids: ['18f0a1'], read: false })

  assertEquals(await p.call('open', { id: '18f0a1', where: 'overlay', agent: 'claude' }), null)
  const [{ options, meta }] = p.views as [(typeof p.views)[number]]
  const { params, ...rest } = options as { params: { thread: string; account: string } }
  assertEquals(rest, { view: 'mail', host: 'overlay', key: '18f0a1', title: 'Re: The deploy is off until Monday', focus: 'take', sendTo: { newTab: { agent: 'claude' } } })
  assertEquals([params.thread, typeof params.account, meta], ['18f0a1', 'string', 'Mira'])

  // deno-lint-ignore no-explicit-any -- what a page is told
  const told: any[] = []
  const page = { instance: 'i1', placement: 1, from: OWNER, post: (m: unknown) => (told.push(m), Promise.resolve()) }
  p.pages([page])
  let head = p.mail({ do: 'hello', thread: params.thread, account: params.account }, page)
  await until('the mail is there', () => (head = told.findLast((m) => m.head)?.head ?? head).state === 'ready')
  assertEquals([head.title, head.messages.length], ['Re: The deploy is off until Monday', 2])
  assertEquals(JSON.stringify(p.mail({ do: 'body', thread: '18f0a1', id: '18f0a1' }, page).tree).includes('look at the retry'), true)
  for (const m of [null, 7, { do: 'body' }, { do: 'body', thread: '../x', id: 1 }, { do: 'delete', thread: '18f0a1' }]) assertEquals(p.mail(m, page) ?? null, null)
  assertEquals((await p.text('18f0a1')).startsWith('A conversation of 2 messages'), true)

  assertEquals(p.buttons.at(-1), { label: 'Mark read', busy: false, view: 1 })
  await p.press('web', 1)
  assertEquals(p.links, [{ url: 'https://mail.google.com/mail/?authuser=sam%40harbor.example#all/18f0a1', client: 7 }])
  await p.press('web', 99)
  await p.press('read', 99)
  assertEquals(p.links.length, 1)
  await p.press('read', 1)
  assertEquals([p.buttons.at(-1)?.label, p.views[0]!.closed], ['Mark unread', true])

  // An agent that is not offered leaves the pick to the person. In a tab a mail that is read stays.
  p.noAgent()
  await p.call('open', { id: '18f0a1', where: 'tab', agent: 'nobody' })
  assertEquals([p.views.length, p.views[1]!.options.host, p.views[1]!.options.sendTo], [2, 'tab', undefined])
  await p.press('read', 2)
  await p.press('read', 2)
  assertEquals([p.buttons.at(-1)?.label, p.views[1]!.closed], ['Mark unread', undefined])

  // With the account its mail's subject goes too, and the name of who wrote it.
  assertEquals([p.views[1]!.title, p.views[1]!.meta], ['Re: The deploy is off until Monday', 'Mira'])
  await p.ask({ do: 'signOut' })
  await until('the title is gone', () => p.views[1]!.title === 'Mail')
  assertEquals(p.views[1]!.meta, null)
  assertEquals(p.logged, [])
  await plugin.deactivate?.()
})

Deno.test('Inbox starts the sign-in, and a sync says how it ended', async () => {
  const p = await started()
  const told = p.events.length
  assertEquals((await p.call('signIn')).started, true)
  assertEquals(p.asked.length, 1)
  p.asked[0]!.done(token('AT-1'))
  await until('a sync', () => p.events.slice(told).filter((e) => e.event === 'sync').at(-1)?.data.state?.state === 'ok')
})
