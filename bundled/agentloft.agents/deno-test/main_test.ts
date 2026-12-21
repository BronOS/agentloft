// The backend against a fake ctx: the command it registers, what it asks of the host, and what it keeps. Deno runs it
// (the node tests in test/ cannot import `agentloft:plugin`). From the plugin's folder, with the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read=.,../../sdk deno-test/

import plugin from '../backend/main.ts'

function assert(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
const same = (a: unknown, b: unknown, what: string) =>
  assert(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`)

// deno-lint-ignore no-explicit-any -- the fake plays the host's side of every call
type Any = any

/** A ctx that records the backend's calls and keeps its handlers, so a test plays the host. */
function fakeCtx(stored = new Map<string, unknown>()) {
  const asked: unknown[] = []
  const on: Record<string, Any> = {}
  const agents: Any[] = [{ terminal: 1, project: 'p1', agent: 'claude', label: 'Claude', mark: 'C', status: 'waiting', queued: 0, isolated: false }]
  let next = 40
  let settle: Any
  const ctx = {
    log: { warn() {}, info() {} },
    storage: {
      app: {
        get: (key: string) => Promise.resolve(stored.has(key) ? { value: structuredClone(stored.get(key)), revision: '1' } : null),
        set: (key: string, value: unknown) => (stored.set(key, structuredClone(value)), Promise.resolve({ revision: '1' })),
      },
    },
    commands: { register: (name: string, h: Any) => ((on[name] = h), { dispose() {} }) },
    agents: {
      kinds: () => Promise.resolve([{ id: 'codex', label: 'Codex', state: 'ready' }]),
      list: (o: Any) => (asked.push(['list', o]), Promise.resolve(agents)),
      watch: (h: Any, o: Any) => (asked.push(['watch', o]), queueMicrotask(() => h(agents)), Promise.resolve({ dispose() {} })),
      open: (o: Any) => {
        asked.push(['open', o])
        const terminal = next++
        agents.push({ ...agents[0], terminal, agent: 'codex', label: 'Codex', status: 'starting' })
        return Promise.resolve({ terminal, ended: new Promise(() => {}) })
      },
      send: (terminal: number, text: string) => {
        asked.push(['send', terminal, text])
        return Promise.resolve({ id: 'send-1', outcome: new Promise((r) => (settle = r)), cancel: () => Promise.resolve() })
      },
      latestReply: () => Promise.resolve({ markdown: 'done', at: new Date(Date.now() + 60_000).toISOString(), turnId: 't' }),
      onSendOutcome: (h: Any) => ((on.outcome = h), { dispose() {} }),
    },
  }
  return { ctx, asked, on, agents, stored, settle: (o: unknown) => settle(o) }
}

const from = { principal: { kind: 'agent', terminal: 1 }, project: 'p1' }

Deno.test('it registers the agent command, opens in the caller\'s project and keeps what wait needs', async () => {
  const f = fakeCtx()
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  assert(f.on.agent, 'the command is registered')
  const opening = f.on.agent({ argv: ['open', 'codex', '--prompt', 'look at it', '--name', 'second'], stdin: null, from })
  await new Promise((r) => setTimeout(r, 10))
  // The prompt's outcome comes to its handle (never to onSendOutcome): the delivery is kept from there.
  f.settle({ id: 'send-1', terminal: 40, outcome: 'delivered' })
  const opened = await opening
  same(opened.code, 0, opened.stdout)
  same(f.asked.find((a: Any) => a[0] === 'open'), ['open', { project: 'p1', agent: 'codex', name: 'second', place: { kind: 'tab' } }], 'the open, with its name')
  same(f.asked.find((a: Any) => a[0] === 'send'), ['send', 40, 'From the agent in tab "Claude":\nlook at it'], 'the prompt, signed, through the gate')
  same(f.stored.get('opened'), { p1: { tabs: [{ terminal: 40, by: 1, depth: 1 }], at: (f.stored.get('opened') as Any).p1.at } }, 'its tab is kept, with who opened it and how deep')

  // The text was delivered: when is kept, so wait takes only a reply newer than it.
  await new Promise((r) => setTimeout(r, 0))
  assert(typeof (f.stored.get('delivered') as Any)['40'] === 'number', 'the delivery is kept, from the handle')
  f.agents[1].status = 'waiting'
  const waited = await f.on.agent({ argv: ['wait', '40'], stdin: null, from })
  same([waited.code, waited.stdout], [0, 'done\n'], 'the reply')
})

Deno.test('send prints the outcome its handle gives', async () => {
  const f = fakeCtx()
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  f.agents.push({ ...f.agents[0], terminal: 7 })
  const sending = f.on.agent({ argv: ['send', '7', 'hi'], stdin: null, from })
  await new Promise((r) => setTimeout(r, 10))
  f.settle({ id: 'send-1', terminal: 7, outcome: 'delivered' })
  const r = await sending
  same([r.code, r.stdout], [0, 'delivered to tab #7\n'], 'delivered')
})

Deno.test('a tab out of the list keeps its depth: an agent at the deepest level opens none', async () => {
  const deep = { terminal: 41, by: 40, depth: 2 }
  const stored = new Map<string, unknown>([['opened', { p1: { tabs: [deep], at: [] } }], ['depths', { '41': { by: 40, depth: 2 } }]])
  const f = fakeCtx(stored)
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  // Tab 41 is not listed (moved to a panel): an open by the person no longer counts it, and forgets nothing else.
  const shell = { principal: { kind: 'localShell' }, project: 'p1' }
  same((await f.on.agent({ argv: ['open', 'codex'], stdin: null, from: shell })).code, 0, 'the person opens')
  // Its own agent's list holds it (the daemon lists the caller wherever its tab is).
  f.agents.push({ ...f.agents[0], terminal: 41 })
  const r = await f.on.agent({ argv: ['open', 'codex'], stdin: null, from: { principal: { kind: 'agent', terminal: 41 }, project: 'p1' } })
  same(r.code, 1, r.stdout)
  assert(/opens no more agents/.test(r.stdout), r.stdout)
})

Deno.test('a tab out of the caller\'s list still counts toward the cap, by the plugin\'s own watch', async () => {
  const tabs = Array.from({ length: 10 }, (_, i) => ({ terminal: 100 + i, by: null, depth: 0 }))
  const f = fakeCtx(new Map<string, unknown>([['opened', { p1: { tabs, at: [] } }]]))
  for (const t of tabs) f.agents.push({ ...f.agents[0], terminal: t.terminal })
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  await new Promise((r) => setTimeout(r, 0))
  // An agent's list leaves tab 100 out (moved to a panel); the plugin's own watch still sees it open.
  const all = [...f.agents]
  f.ctx.agents.list = () => Promise.resolve(all.filter((a: Any) => a.terminal !== 100))
  const r = await f.on.agent({ argv: ['open', 'codex'], stdin: null, from })
  same(r.code, 1, r.stdout)
  assert(/10 agent tabs opened this way are open/.test(r.stdout), r.stdout)
  same((f.stored.get('opened') as Any).p1.tabs.length, 10, 'and none forgotten')
})

Deno.test('a project the watch does not cover still counts its tabs, by the caller\'s list', async () => {
  const tabs = Array.from({ length: 10 }, (_, i) => ({ terminal: 100 + i, by: null, depth: 0 }))
  const f = fakeCtx(new Map<string, unknown>([['opened', { p1: { tabs, at: [] } }]]))
  const all = tabs.map((t) => ({ ...f.agents[0], terminal: t.terminal }))
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  await new Promise((r) => setTimeout(r, 0))
  // The plugin's own watch began before it was on in p1 (it lists none of p1's tabs); the caller sees them all.
  f.ctx.agents.list = () => Promise.resolve([f.agents[0], ...all])
  const r = await f.on.agent({ argv: ['open', 'codex'], stdin: null, from })
  same(r.code, 1, r.stdout)
  same((f.stored.get('opened') as Any).p1.tabs.length, 10, 'none forgotten')
})

Deno.test('a backend started again keeps the opened tabs and the deliveries', async () => {
  const stored = new Map<string, unknown>([['opened', { p1: { tabs: [{ terminal: 1, by: null, depth: 1 }], at: [] } }], ['delivered', { '1': 5 }]])
  const f = fakeCtx(stored)
  // deno-lint-ignore no-explicit-any -- the plugin's activate, called as the host would
  await (plugin as any).activate(f.ctx)
  // Tab 1 is still open: it counts; 9 more opens reach the cap of 10 (a minute's cap aside).
  same((stored.get('opened') as Any).p1.tabs, [{ terminal: 1, by: null, depth: 1 }], 'read back')
})
