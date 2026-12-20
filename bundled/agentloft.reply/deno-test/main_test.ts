// The backend against a fake ctx: what it asks of the host, and that a page keeps its terminal. Deno runs it (the
// node tests in test/ cannot import `agentloft:plugin`). From the plugin's folder, with the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read=.,../../sdk deno-test/

import plugin from '../backend/main.ts'

function assert(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Handler = (...args: any[]) => any

/** A ctx that records what the backend asks and keeps its handlers, so a test can play the host. */
function fakeCtx(open: { placement: string; key: string }[] = [], later?: { agents: unknown[]; ms: number }) {
  const opened: unknown[] = []
  const holds: string[] = []
  const updates: unknown[] = []
  const on: Record<string, Handler> = {}
  let calls = 0
  const counted = <T>(v: T) => {
    if (++calls > 200) throw new Error('the backend called the host too often')
    return v
  }
  const reg = { dispose() {} }
  const ctx = {
    log: { warn() {}, info() {} },
    lifecycle: { hold: (why: string) => counted((holds.push(why), Promise.resolve(reg))) },
    actions: {
      update: (action: string, state: unknown) => counted((updates.push({ action, state }), Promise.resolve())),
      on: (_a: string, h: Handler) => ((on.press = h), reg),
    },
    agents: {
      kinds: () => counted(Promise.resolve([{ id: 'claude', label: 'Claude', replies: true }])),
      watch: (h: Handler) => {
        on.agents = h
        // A host that sends the first list a little after the watch is set up.
        if (later) setTimeout(() => h(later.agents), later.ms)
        return counted(Promise.resolve(reg))
      },
      latestReply: () => counted(Promise.resolve({ markdown: '**hi**', at: 1, turnId: 't1' })),
    },
    projects: { watch: (h: Handler) => counted((h([{ id: 'p1', open: true }]), Promise.resolve(reg))) },
    views: {
      list: () =>
        counted(
          Promise.resolve(open.map((v) => ({ ...v, view: 'reply', project: 'p1', closed: new Promise(() => {}) }))),
        ),
      watch: (_v: string, h: Handler) => counted(((on.views = h), Promise.resolve(reg))),
      onMessage: (_v: string, h: Handler) => ((on.message = h), reg),
      open: (o: unknown) =>
        counted(
          (opened.push(o),
            Promise.resolve({ placement: 'pl9', setMeta: () => Promise.resolve(), closed: new Promise(() => {}) })),
        ),
    },
  }
  return { ctx, holds, updates, on, opened }
}

const claude = { terminal: 7, project: 'p1', kind: 'claude', label: 'Claude', status: 'idle' }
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
    const f = fakeCtx([{ placement: 'pl1', key: 'terminal-7' }])
    await plugin.activate(f.ctx as never)
    f.on.agents([claude])
    await settle()
    const answer = await f.on.message({ get: true }, { placement: 'pl1' })
    assert(answer.markdown === '**hi**', `answer: ${JSON.stringify(answer)}`)
  },
})

Deno.test({
  name: 'a window list without the page (none attached yet) does not forget its terminal',
  sanitizeOps: false,
  fn: async () => {
    const f = fakeCtx([{ placement: 'pl1', key: 'terminal-7' }])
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
    const f = fakeCtx([], { agents: [claude], ms: 20 })
    await plugin.activate(f.ctx as never)
    await f.on.press({ terminal: 7 }, {})
    assert(f.opened.length === 1, `opened: ${JSON.stringify(f.opened)}`)
  },
})
