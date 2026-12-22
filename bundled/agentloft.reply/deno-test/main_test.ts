// The backend against a fake ctx: what it asks of the host, and that a page keeps its terminal. Deno runs it (the
// node tests in test/ cannot import `agentloft:plugin`). From the plugin's folder, with the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read=.,../../sdk deno-test/

import plugin from '../backend/main.ts'

function assert(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
async function assertRejects(work: () => Promise<unknown>) {
  let threw = false
  await work().catch(() => (threw = true))
  assert(threw, 'it should have been refused')
}

// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Handler = (...args: any[]) => any

type Kind = { id: string; label?: string; replies: boolean }
type Options = {
  /** Pages open before the backend started. */
  open?: { placement: string; key: string }[]
  /** A host that sends the first agents list a little after the watch is set up. */
  later?: { agents: unknown[]; ms: number }
  /** What `kinds()` answers, read at each call. */
  kinds?: () => Kind[]
  /** A host whose first projects list comes as a later signal, after `watch` answered. */
  projectsLater?: boolean
  /** The terminal's latest reply, read at each call. */
  reply?: () => { markdown: string; at: string; turnId: string }
  /** The stores, by project and `app`: another backend's, to play this one started again. */
  stores?: Map<string, Map<string, unknown>>
  /** The host calls past which the backend is taken to loop. */
  maxCalls?: number
  /** The placement `views.open` answers: an open view's, when its key matches one. */
  openAt?: string
}

/** A ctx that records what the backend asks and keeps its handlers, so a test can play the host. */
function fakeCtx({ open = [], later, kinds, projectsLater, reply, stores = new Map(), maxCalls = 400, openAt = 'pl9' }: Options = {}) {
  const opened: unknown[] = []
  const read: unknown[] = []
  const holds: string[] = []
  const updates: unknown[] = []
  /** The titles set on views, by placement, in order. */
  const titled: [string, string][] = []
  const on: Record<string, Handler> = {}
  let calls = 0
  const counted = <T>(v: T) => {
    if (++calls > maxCalls) throw new Error('the backend called the host too often')
    return v
  }
  const reg = { dispose() {} }
  // Each project's store, and the app's, in memory.
  const store = (project: string) => {
    if (!stores.has(project)) stores.set(project, new Map())
    const m = stores.get(project)!
    return {
      get: (key: string) => counted(Promise.resolve(m.has(key) ? { value: structuredClone(m.get(key)), revision: '1' } : null)),
      set: (key: string, value: unknown) => counted((m.set(key, structuredClone(value)), Promise.resolve({ revision: '1' }))),
      delete: (key: string) => counted((m.delete(key), Promise.resolve())),
    }
  }
  const handle = (placement: string) => ({
    setMeta: () => Promise.resolve(),
    setTitle: (t: string) => (titled.push([placement, t]), Promise.resolve()),
  })
  const ctx = {
    log: { warn() {}, info() {} },
    storage: { project: (id: string) => store(id), app: store('app') },
    lifecycle: { hold: (why: string) => counted((holds.push(why), Promise.resolve(reg))) },
    actions: {
      update: (action: string, state: unknown) => counted((updates.push({ action, state }), Promise.resolve())),
      on: (_a: string, h: Handler) => ((on.press = h), reg),
    },
    agents: {
      kinds: () => counted(Promise.resolve(kinds ? kinds() : [{ id: 'claude', label: 'Claude', replies: true }])),
      watch: (h: Handler) => {
        on.agents = h
        // A host that sends the first list a little after the watch is set up.
        if (later) setTimeout(() => h(later.agents), later.ms)
        return counted(Promise.resolve(reg))
      },
      latestReply: (terminal: unknown) =>
        counted(
          (read.push(terminal),
            Promise.resolve(reply ? reply() : { markdown: '**hi**', at: '2026-12-20T12:00:00Z', turnId: 't1' })),
        ),
    },
    projects: {
      watch: (h: Handler) => {
        const first = () => h([{ id: 'p1', open: true }])
        if (projectsLater) setTimeout(first, 0)
        else first()
        return counted(Promise.resolve(reg))
      },
    },
    views: {
      list: () =>
        counted(
          Promise.resolve(open.map((v) => ({ ...v, view: 'reply', project: 'p1', closed: new Promise(() => {}), ...handle(v.placement) }))),
        ),
      watch: (_v: string, h: Handler) => counted(((on.views = h), Promise.resolve(reg))),
      onMessage: (_v: string, h: Handler) => ((on.message = h), reg),
      onSendText: (_v: string, h: Handler) => ((on.sendText = h), reg),
      onSendOutcome: (_v: string, h: Handler) => ((on.outcome = h), reg),
      open: (o: unknown) =>
        counted(
          (opened.push(o),
            Promise.resolve({ placement: openAt, closed: new Promise(() => {}), ...handle(openAt) })),
        ),
    },
  }
  return { ctx, holds, updates, on, opened, read, stores, titled }
}

const claude = { terminal: 7, project: 'p1', agent: 'claude', label: 'Claude', status: 'waiting' }
const settle = () => new Promise((r) => setTimeout(r, 0))

Deno.test({
  name: 'it keeps itself running: watches alone do not, and an idle stop would drop its hidden buttons',
  sanitizeOps: false,
  fn: async () => {
    const f = fakeCtx()
    await plugin.activate(f.ctx as never)
    assert(f.holds.length === 1, `holds: ${JSON.stringify(f.holds)}`)
  },
})

Deno.test({
  name: 'a page open before the backend started again still gets its own terminal’s reply',
  sanitizeOps: false,
  fn: async () => {
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }] })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    const answer = await f.on.message({ get: true }, { placement: 'pl1' })
    assert(answer.markdown === '**hi**', `answer: ${JSON.stringify(answer)}`)
  },
})

Deno.test({
  name: 'a page that asks before the backend, started again, knows its agent waits for it and gets the reply',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], later: { agents: [claude], ms: 20 } })
    await plugin.activate(f.ctx as never)
    const answer = await f.on.message({ get: true }, { placement: 'pl1' })
    assert(answer.markdown === '**hi**' && answer.label === 'Claude', `answer: ${JSON.stringify(answer)}`)
  },
})

Deno.test({
  name: 'a window list without the page (none attached yet) does not forget its terminal',
  sanitizeOps: false,
  fn: async () => {
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }] })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([])
    const answer = await f.on.message({ get: true }, { placement: 'pl1' })
    assert(answer.markdown === '**hi**', `answer: ${JSON.stringify(answer)}`)
  },
})

Deno.test({
  name: 'a press that started the backend waits for the agents it watches, then opens the reply',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const f = fakeCtx({ later: { agents: [claude], ms: 20 } })
    await plugin.activate(f.ctx as never)
    await f.on.press({ terminal: 7 }, {})
    assert(f.opened.length === 1, `opened: ${JSON.stringify(f.opened)}`)
    // Its notes go to the agent it is the reply of, unless the person picks another.
    const to = (f.opened[0] as { sendTo?: unknown }).sendTo
    // The line a direct press types, declared with the default so the window shows it beside the button.
    assert(
      JSON.stringify(to) === '{"terminal":7,"typed":"These are my notes on the reply above; please address each one."}',
      `sendTo: ${JSON.stringify(to)}`,
    )
  },
})

Deno.test({
  name: 'a press whose agent is still not known after the wait tells the person, in plain words, and opens nothing',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const f = fakeCtx()
    await plugin.activate(f.ctx as never)
    let err: { code?: string; message?: string } | undefined
    await Promise.resolve(f.on.press({ terminal: 7 }, {})).catch((e) => (err = e))
    assert(f.opened.length === 0, `opened: ${JSON.stringify(f.opened)}`)
    // The window shows a press's error as a notice: these words are what the person reads.
    assert(err?.code === 'failed' && /not known yet/.test(err.message ?? '') && /again/.test(err.message ?? ''), String(err))
  },
})

Deno.test({
  name: 'an adapter approved after the backend started gets the button on its agents',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let kinds: Kind[] = [{ id: 'claude', replies: true }]
    const f = fakeCtx({ kinds: () => kinds })
    await plugin.activate(f.ctx as never)
    // Codex is approved later: its agents come in a list the backend has no kind for yet.
    kinds = [{ id: 'claude', replies: true }, { id: 'codex', replies: true }]
    f.on.agents([{ terminal: 9, project: 'p1', agent: 'codex', label: 'Codex', status: 'busy' }])
    await settle()
    assert(f.read.includes(9), `read: ${JSON.stringify(f.read)}`)
    const shown = f.updates.some((u) => JSON.stringify(u).includes('"hidden":false') && JSON.stringify(u).includes('9'))
    assert(shown, `updates: ${JSON.stringify(f.updates)}`)
  },
})

Deno.test({
  name: 'a press that started the backend opens the reply when the first lists come as later signals',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // As the real host does: each watch answers first, then its first list arrives as a signal.
    const f = fakeCtx({ projectsLater: true, later: { agents: [claude], ms: 20 } })
    await plugin.activate(f.ctx as never)
    await f.on.press({ terminal: 7 }, {})
    assert(f.opened.length === 1, `opened: ${JSON.stringify(f.opened)}`)
  },
})

/** A backend with the page of terminal 7's view open at `pl1`, which was given its reply, and that page's posts. */
async function withPage(options: Options = {}) {
  const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], ...options })
  await plugin.activate(f.ctx as never)
  f.on.agents([claude])
  await settle()
  const posts: unknown[] = []
  f.on.views([{ placement: 'pl1', post: (m: unknown) => (posts.push(m), Promise.resolve()) }])
  await f.on.message({ get: true }, { placement: 'pl1' })
  return { f, posts }
}

Deno.test({
  name: 'a page’s notes are kept for the reply it shows, and Send to agent sends them',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    const page = { placement: 'pl1' }
    assert((await f.on.message({ notes: 'get' }, page)).notes.length === 0, 'no notes at first')
    await f.on.message({ notes: 'add', quote: 'the limiter', text: 'Cap it at 5.' }, page)
    const after = await f.on.message({ notes: 'add', text: 'And add a test.' }, page)
    assert(after.notes.length === 2, `notes: ${JSON.stringify(after)}`)
    assert(f.stores.get('p1')?.has('notes:7:t1'), `stored: ${JSON.stringify([...f.stores.get('p1') ?? []])}`)
    const answer = await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })
    const want = [
      'About: Claude\'s latest reply',
      '',
      // Said of the reply's agent by name: the text may go to another agent.
      'My notes on Claude\'s reply.',
      'Notes that quote a passage are about that passage; the others are about the whole reply.',
      '',
      '1. > the limiter',
      '   Note: Cap it at 5.',
      '2. (whole reply)',
      '   Note: And add a test.',
    ].join('\n')
    assert(answer.text === want, `text: ${answer.text}`)
    // The line typed after the pasted notes, which the agent reads as the person's own words.
    assert(answer.typed === 'These are my notes on the reply above; please address each one.', JSON.stringify(answer))
    const removed = await f.on.message({ notes: 'remove', note: after.notes[0] }, page)
    assert(removed.notes.length === 1 && removed.notes[0].text === 'And add a test.', JSON.stringify(removed))
  },
})

Deno.test({
  name: 'notes past what one send takes are refused with words that say what to do',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    for (let i = 0; i < 20; i++) await f.on.message({ notes: 'add', text: `${i} ${'x'.repeat(3900)}` }, { placement: 'pl1' })
    let err: { code?: string; message?: string; reason?: string } = {}
    await Promise.resolve(f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).catch((e) => (err = e))
    assert(err.code === 'limited' && /64 KiB/.test(err.message ?? '') && /Remove some first/.test(err.message ?? ''), JSON.stringify(err))
  },
})

Deno.test({
  name: 'Send to agent with no notes is refused, and a note past its cap is refused with words the page shows',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    let code: string = ''
    let words = ''
    await Promise.resolve(f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).catch((e) => {
      code = e.code
      words = e.message
    })
    // The person reads these words where they pressed Send.
    assert((code as string) === 'badParams' && words === 'There are no notes to send.', `${code}: ${words}`)
    await Promise.resolve(f.on.message({ notes: 'add', text: 'x'.repeat(4001) }, { placement: 'pl1' })).catch((e) => {
      code = e.code
      words = e.message
    })
    assert(code === 'limited' && /4,000/.test(words), `${code}: ${words}`)
    // A page that names another reply is not heard: the notes are the shown reply's.
    await f.on.message({ notes: 'add', text: 'mine', terminal: 8, turnId: 'zz' }, { placement: 'pl1' })
    assert([...f.stores.get('p1')!.keys()].includes('notes:7:t1'), 'scoped to the shown reply')
  },
})

Deno.test({
  name: 'a delivered send clears the reply’s notes and tells its pages; a dropped one keeps them',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f, posts } = await withPage()
    const page = { placement: 'pl1' }
    await f.on.message({ notes: 'add', text: 'Keep me.' }, page)
    await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })
    await f.on.outcome({ id: 's1', terminal: 7, outcome: 'dropped', reason: 'cleared', placement: 'pl1', view: 'reply' })
    await settle()
    assert((await f.on.message({ notes: 'get' }, page)).notes.length === 1, 'kept on dropped')
    assert(!posts.some((m) => JSON.stringify(m) === '{"notes":[]}'), `posts: ${JSON.stringify(posts)}`)
    await f.on.sendText({ id: 's2', placement: 'pl1', from: {} })
    await f.on.outcome({ id: 's2', terminal: 7, outcome: 'delivered', placement: 'pl1', view: 'reply' })
    await settle()
    assert((await f.on.message({ notes: 'get' }, page)).notes.length === 0, 'cleared on delivered')
    assert(posts.some((m) => JSON.stringify(m) === '{"notes":[]}'), `posts: ${JSON.stringify(posts)}`)
  },
})

Deno.test({
  name: 'a delivered send clears the notes it carried, not one added while it waited',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    const page = { placement: 'pl1' }
    await f.on.message({ notes: 'add', text: 'Sent with it.' }, page)
    await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })
    await f.on.message({ notes: 'add', text: 'Added while it waited.' }, page)
    f.on.outcome({ id: 's1', outcome: 'delivered' })
    await settle()
    const left = (await f.on.message({ notes: 'get' }, page)).notes
    assert(left.length === 1 && left[0].text === 'Added while it waited.', JSON.stringify(left))
  },
})

Deno.test({
  name: 'texts given for popovers never sent are forgotten at their cancel, so they do not push out a send still held',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // Each text given reads the reply's notes and writes its send: more host calls than a test usually makes.
    const { f } = await withPage({ maxCalls: 2000 })
    const page = { placement: 'pl1' }
    await f.on.message({ notes: 'add', text: 'Held.' }, page)
    await f.on.sendText({ id: 'held', placement: 'pl1', from: {} })
    // The person opens the popover again and again and closes it: each text given is dropped, cancelled, with no
    // terminal, as it never went to an agent.
    for (let i = 0; i < 70; i++) {
      await f.on.sendText({ id: `c${i}`, placement: 'pl1', from: {} })
      f.on.outcome({ id: `c${i}`, outcome: 'dropped', reason: 'cancelled', placement: 'pl1', view: 'reply' })
    }
    await settle()
    f.on.outcome({ id: 'held', terminal: 7, outcome: 'delivered', placement: 'pl1', view: 'reply' })
    await settle()
    const left = (await f.on.message({ notes: 'get' }, page)).notes
    assert(left.length === 0, `cleared on delivered: ${JSON.stringify(left)}`)
  },
})

Deno.test({
  name: 'two windows on one view: each sends the notes of the reply it shows, and its delivery clears only those',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let turn = { markdown: 'first', at: '2026-12-20T12:00:00Z', turnId: 't1' }
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => turn })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    const one = { placement: 'pl1', from: { client: 1 } }
    const two = { placement: 'pl1', from: { client: 2 } }
    f.on.views([{ ...one, post: () => Promise.resolve() }, { ...two, post: () => Promise.resolve() }])
    await f.on.message({ get: true }, one)
    // A newer reply: the second window shows it, the first still shows the first.
    turn = { markdown: 'second', at: '2026-12-20T12:05:00Z', turnId: 't2' }
    await f.on.message({ get: true }, two)
    await f.on.message({ notes: 'add', text: 'On the first reply.' }, one)
    await f.on.message({ notes: 'add', text: 'On the second reply.' }, two)
    const text = (await f.on.sendText({ id: 's1', placement: 'pl1', from: { client: 1 } })).text
    assert(text.includes('On the first reply.') && !text.includes('On the second reply.'), text)
    f.on.outcome({ id: 's1', outcome: 'delivered' })
    await settle()
    assert((await f.on.message({ notes: 'get' }, one)).notes.length === 0, 'the first reply’s notes are cleared')
    const kept = (await f.on.message({ notes: 'get' }, two)).notes
    assert(kept.length === 1 && kept[0].text === 'On the second reply.', JSON.stringify(kept))
  },
})

Deno.test({
  name: 'a note keeps where its passage was selected, for the page to mark it there',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    const page = { placement: 'pl1' }
    const after = await f.on.message({ notes: 'add', quote: 'hi', pos: 0, text: 'Why?' }, page)
    assert(after.notes[0]?.pos === 0, JSON.stringify(after))
  },
})

Deno.test({
  name: 'a send delivered after the backend started again still clears the notes it carried',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    await f.on.message({ notes: 'add', text: 'Sent with it.' }, { placement: 'pl1' })
    await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })
    assert(f.stores.get('p1')?.has('notes:7:t1'), 'the note is kept while the send waits')
    // The backend stops and starts again; the outcome comes before it knows any agent.
    const again = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], stores: f.stores })
    await plugin.activate(again.ctx as never)
    again.on.outcome({ id: 's1', terminal: 7, outcome: 'delivered', placement: 'pl1', view: 'reply' })
    await settle()
    await settle()
    assert(!f.stores.get('p1')?.has('notes:7:t1'), `stored: ${JSON.stringify([...f.stores.get('p1') ?? []])}`)
  },
})

Deno.test({
  name: 'the about line names the tab as the person sees it, on one line, and leaves it out when no title is known',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { f } = await withPage()
    const page = { placement: 'pl1' }
    await f.on.message({ notes: 'add', text: 'Cap it.' }, page)
    f.on.agents([{ ...claude, title: 'rate\nlimiter\u2028"v2"' }])
    await settle()
    const named = (await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).text
    assert(named.split('\n')[0] === 'About: Claude\'s latest reply in the tab "rate limiter "v2""', named.split('\n')[0])
    f.on.agents([{ ...claude, title: '\u0007\n' }])
    await settle()
    const blank = (await f.on.sendText({ id: 's3', placement: 'pl1', from: {} })).text
    assert(blank.split('\n')[0] === 'About: Claude\'s latest reply', blank.split('\n')[0])
    f.on.agents([claude])
    await settle()
    const plain = (await f.on.sendText({ id: 's2', placement: 'pl1', from: {} })).text
    assert(plain.split('\n')[0] === 'About: Claude\'s latest reply', plain.split('\n')[0])
  },
})

Deno.test({
  name: 'the overlay is titled with the tab’s name, else the agent’s label, and follows a rename',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const f = fakeCtx()
    await plugin.activate(f.ctx as never)
    f.on.agents([{ ...claude, title: 'webhooks', model: 'opus' }])
    await settle()
    await f.on.press({ terminal: 7 }, {})
    assert((f.opened[0] as { title?: string }).title === 'webhooks', JSON.stringify(f.opened[0]))
    f.on.agents([{ ...claude, title: 'hooks v2', model: 'opus' }])
    await settle()
    assert(JSON.stringify(f.titled) === '[["pl9","hooks v2"]]', JSON.stringify(f.titled))
    const g = fakeCtx()
    await plugin.activate(g.ctx as never)
    g.on.agents([claude])
    await settle()
    await g.on.press({ terminal: 7 }, {})
    assert((g.opened[0] as { title?: string }).title === 'Claude', JSON.stringify(g.opened[0]))
  },
})

Deno.test({
  name: 'pressed again for a view already open, its pages are told to show the latest reply',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], openAt: 'pl1' })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    const posts: unknown[] = []
    f.on.views([{ placement: 'pl1', post: (m: unknown) => (posts.push(m), Promise.resolve()) }])
    await f.on.press({ terminal: 7 }, {})
    assert(posts.some((m) => JSON.stringify(m) === '{"show":"latest"}'), JSON.stringify(posts))
  },
})

Deno.test({
  name: 'notes left on an earlier reply are listed for the page on the latest, which can go back to it and send them',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let latest = { markdown: 'first', at: '2026-12-20T12:00:00Z', turnId: 't1' }
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => latest })
    await plugin.activate(f.ctx as never)
    f.on.agents([{ ...claude, title: 'webhooks' }])
    await settle()
    const posts: unknown[] = []
    f.on.views([{ placement: 'pl1', post: (m: unknown) => (posts.push(m), Promise.resolve()) }])
    const page = { placement: 'pl1' }
    const first = await f.on.message({ get: true }, page)
    assert(JSON.stringify(first.unsent) === '[]', JSON.stringify(first))
    await f.on.message({ notes: 'add', text: 'Cap it.' }, page)
    await f.on.message({ notes: 'add', text: 'And log it.' }, page)
    // A newer reply comes, and the page moves to it.
    latest = { markdown: 'second', at: '2026-12-20T12:09:00Z', turnId: 't2' }
    f.on.agents([{ ...claude, title: 'webhooks', status: 'busy' }])
    f.on.agents([{ ...claude, title: 'webhooks' }])
    await settle()
    const now = await f.on.message({ get: true }, page)
    assert(now.turnId === 't2', JSON.stringify(now))
    assert(JSON.stringify(now.unsent) === '[{"turnId":"t1","at":"2026-12-20T12:00:00Z","count":2,"kept":true}]', JSON.stringify(now.unsent))
    assert((await f.on.message({ notes: 'get' }, page)).notes.length === 0, 'the latest has none')
    // Back to the earlier one: its text and notes, and a send says which reply they are about.
    const back = await f.on.message({ get: 'earlier', turnId: 't1' }, page)
    assert(back.markdown === 'first' && back.earlier === true, JSON.stringify(back))
    assert((await f.on.message({ notes: 'get' }, page)).notes.length === 2, 'its notes')
    const text = (await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).text
    const about = text.split('\n')[0]
    assert(/^About: Claude's reply of .+ in the tab "webhooks"$/.test(about) && !about.includes('latest'), about)
    // Nine minutes apart: the time reads to the minute.
    assert(!/\d:\d\d:\d\d/.test(about), about)
    // Delivered: its notes, and the reply kept for them, are gone; the page on the latest hears none wait.
    f.on.outcome({ id: 's1', terminal: 7, outcome: 'delivered', placement: 'pl1', view: 'reply' })
    await settle()
    await settle()
    assert(posts.some((m) => JSON.stringify(m) === '{"unsent":[]}'), JSON.stringify(posts))
    await assertRejects(() => f.on.message({ get: 'earlier', turnId: 't1' }, page))
  },
})

Deno.test({
  name: 'a note added to a reply the page still shows, after a newer one came, keeps that reply for going back to',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let latest = { markdown: 'first', at: '2026-12-20T12:00:00Z', turnId: 't1' }
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => latest })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    await f.on.message({ get: true }, page)
    // A newer reply comes while the person is mid-note: the page stays on the first one, and the note goes there.
    latest = { markdown: 'second', at: '2026-12-20T12:09:00Z', turnId: 't2' }
    f.on.agents([{ ...claude, status: 'busy' }])
    f.on.agents([claude])
    await settle()
    await f.on.message({ notes: 'add', text: 'On the first.' }, page)
    const now = await f.on.message({ get: true }, page)
    assert(now.turnId === 't2' && now.unsent.length === 1, JSON.stringify(now))
    const back = await f.on.message({ get: 'earlier', turnId: 't1' }, page)
    assert(back.markdown === 'first', JSON.stringify(back))
  },
})

Deno.test({
  name: 'notes on an earlier reply of the same minute as the latest say its time to the second',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let latest = { markdown: 'first', at: '2026-12-20T12:00:10Z', turnId: 't1' }
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => latest })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    await f.on.message({ get: true }, page)
    await f.on.message({ notes: 'add', text: 'Cap it.' }, page)
    latest = { markdown: 'second', at: '2026-12-20T12:00:40Z', turnId: 't2' }
    f.on.agents([{ ...claude, status: 'busy' }])
    f.on.agents([claude])
    await settle()
    await f.on.message({ get: true }, page)
    const back = await f.on.message({ get: 'earlier', turnId: 't1' }, page)
    // The page reads the latest's time too, to tell the two apart.
    assert(back.latestAt === '2026-12-20T12:00:40Z', JSON.stringify(back))
    const about = (await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).text.split('\n')[0]
    assert(/^About: Claude's reply of \d+:\d\d:\d\d/.test(about), about)
  },
})

Deno.test({
  name: 'the time in the notes is written as the asking page writes it: its locale, zone and hour cycle',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let latest = { markdown: 'first', at: '2026-12-20T15:04:10Z', turnId: 't1' }
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => latest })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    const where = { locale: 'de-DE', timeZone: 'Europe/Berlin', hourCycle: 'h23' }
    await f.on.message({ get: true, where }, page)
    await f.on.message({ notes: 'add', text: 'Cap it.' }, page)
    latest = { markdown: 'second', at: '2026-12-20T15:20:00Z', turnId: 't2' }
    f.on.agents([{ ...claude, status: 'busy' }])
    f.on.agents([claude])
    await settle()
    await f.on.message({ get: true, where }, page)
    await f.on.message({ get: 'earlier', turnId: 't1', where }, page)
    const about = (await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })).text.split('\n')[0]
    assert(/^About: Claude's reply of 16:04(?![:\d ]?[AP]M|:\d)/.test(about), about)
    // A page's word the clock cannot take is refused, not kept.
    await assertRejects(() => f.on.message({ get: true, where: { locale: 7 } }, page))
  },
})

/** A newer reply of the agent, which the page is given. */
async function turn(f: ReturnType<typeof fakeCtx>, page: { placement: string }) {
  f.on.agents([{ ...claude, status: 'busy' }])
  f.on.agents([claude])
  await settle()
  return await f.on.message({ get: true }, page)
}

Deno.test({
  name: 'an earlier reply kept only in the store: its last note removed and another added, it is still kept to go back to',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let n = 1
    const f = fakeCtx({ open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => ({ markdown: `reply ${n}`, at: `2026-12-20T12:0${n}:00Z`, turnId: `t${n}` }) })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    await f.on.message({ get: true }, page)
    await f.on.message({ notes: 'add', text: 'One.' }, page)
    // Enough newer replies that the first is no longer among those given to pages: only the store keeps it.
    for (n = 2; n <= 6; n++) await turn(f, page)
    const back = await f.on.message({ get: 'earlier', turnId: 't1' }, page)
    assert(back.markdown === 'reply 1', JSON.stringify(back))
    const [one] = (await f.on.message({ notes: 'get' }, page)).notes
    await f.on.message({ notes: 'remove', note: one }, page)
    await f.on.message({ notes: 'add', text: 'Two.' }, page)
    const now = await f.on.message({ get: true }, page)
    assert(JSON.stringify(now.unsent.map((u: { turnId: string; kept: boolean }) => [u.turnId, u.kept])) === '[["t1",true]]', JSON.stringify(now.unsent))
    assert((await f.on.message({ get: 'earlier', turnId: 't1' }, page)).markdown === 'reply 1', 'kept')
  },
})

Deno.test({
  name: 'notes on an earlier reply whose text was not kept can still be gone back to, sent and removed',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let n = 1
    const stores = new Map<string, Map<string, unknown>>()
    const f = fakeCtx({ stores, open: [{ placement: 'pl1', key: 'terminal-7' }], reply: () => ({ markdown: `reply ${n}`, at: `2026-12-20T12:0${n}:00Z`, turnId: `t${n}` }) })
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    f.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    await f.on.message({ get: true }, page)
    await f.on.message({ notes: 'add', text: 'One.' }, page)
    await f.on.message({ notes: 'add', text: 'Two.' }, page)
    for (n = 2; n <= 6; n++) await turn(f, page)
    // Too long to keep beside its notes: only the notes are.
    stores.get('p1')!.delete('reply:7:t1')
    const now = await f.on.message({ get: true }, page)
    assert(now.unsent[0]?.turnId === 't1' && now.unsent[0].kept === false, JSON.stringify(now.unsent))
    const back = await f.on.message({ get: 'earlier', turnId: 't1' }, page)
    assert(back.earlier === true && back.gone === true && back.turnId === 't1' && back.markdown === '', JSON.stringify(back))
    const list = (await f.on.message({ notes: 'get' }, page)).notes
    assert(list.length === 2, JSON.stringify(list))
    const sent = await f.on.sendText({ id: 's1', placement: 'pl1', from: {} })
    assert(sent.text.includes('One.') && sent.text.includes('Two.'), sent.text)
    const left = (await f.on.message({ notes: 'remove', note: list[0] }, page)).notes
    assert(left.length === 1 && left[0].text === 'Two.', JSON.stringify(left))
  },
})

Deno.test({
  name: 'a page back after a restart says which reply it shows, and a note it adds goes there, its text kept',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let n = 1
    const stores = new Map<string, Map<string, unknown>>()
    const reply = () => ({ markdown: `reply ${n}`, at: `2026-12-20T12:0${n}:00Z`, turnId: `t${n}` })
    const before = fakeCtx({ stores, open: [{ placement: 'pl1', key: 'terminal-7' }], reply })
    await plugin.activate(before.ctx as never)
    before.on.agents([claude])
    await settle()
    before.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    const page = { placement: 'pl1' }
    await before.on.message({ get: true }, page)
    await before.on.message({ notes: 'add', text: 'One.' }, page)
    n = 2
    await turn(before, page)
    await before.on.message({ get: 'earlier', turnId: 't1' }, page)
    // A new backend, on the same store: it has given this page nothing yet.
    const after = fakeCtx({ stores, open: [{ placement: 'pl1', key: 'terminal-7' }], reply })
    await plugin.activate(after.ctx as never)
    after.on.agents([claude])
    await settle()
    after.on.views([{ placement: 'pl1', post: () => Promise.resolve() }])
    assert((await after.on.message({ showing: 't1' }, page)).showing === true, 'heard')
    const list = (await after.on.message({ notes: 'add', text: 'Two.' }, page)).notes
    assert(JSON.stringify(list.map((x: { text: string }) => x.text)) === '["One.","Two."]', JSON.stringify(list))
    await assertRejects(() => after.on.message({ showing: 7 }, page))
  },
})
