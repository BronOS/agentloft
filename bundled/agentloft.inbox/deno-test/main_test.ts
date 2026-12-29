// The real backend over a fake ctx with made-up sources: what the screen asks and is told, the badge, and what gets out. The
// lists themselves are tested in test/ (node). From the plugin's folder, with agentloft's pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read deno-test/

import { AgentloftError } from 'agentloft:plugin'
import plugin from '../backend/main.ts'

function assertEquals(got: unknown, want: unknown) {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)]
  if (a !== b) throw new Error(`got ${a}, want ${b}`)
}
// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Any = any

const OWNER = { principal: { kind: 'owner' }, client: 7, project: 'p1' }
const HOUR = 3_600_000
const item = (id: string, more = {}) => ({ id, rev: `${id}.1`, title: `Title ${id}`, time: '2026-12-28T10:00:00.000Z', read: false, ...more })

/** A source: its list, and what it was asked. */
class Made {
  list = 1
  state: Any = { state: 'ok', text: '', at: '2026-12-28T10:00:00.000Z' }
  calls: Any[] = []
  answers: Record<string, Any> = {}
  constructor(readonly plugin: string, readonly name: string, public items: Any[], readonly projects = ['p1', 'p2']) {}
  ask(method: string, args: Any, options: Any) {
    this.calls.push({ method, args, options })
    if (this.answers[method]) return this.answers[method](args, options)
    if (method === 'describe') return { name: this.name, scope: 'All', gives: 'items', can: ['open', 'setRead', 'content', 'signIn'] }
    if (method === 'snapshot') return { list: this.list, total: this.items.length, items: this.items, state: this.state }
    if (method === 'setRead') {
      this.items = this.items.map((i) => (args.ids.includes(i.id) ? { ...i, read: args.read } : i))
      this.list++
      return { done: args.ids, refused: [] }
    }
    return method === 'signIn' ? { started: true, state: this.state } : null
  }
  of(method: string) {
    return this.calls.filter((c) => c.method === method)
  }
}

async function started(made: Made[], marks = new Map<string, unknown>(), collect?: () => Promise<Any[]>) {
  let onPage: Any, onEvent: Any, onSettings: Any, onViews: Any
  const reg = { dispose() {} }
  const posted: Any[] = []
  const logged: string[] = []
  // One view in each project, and its panel is closed: no page.
  const badges: Record<string, Any> = {}
  const views = ['p1', 'p2'].map((project, i) => ({ placement: i + 1, project, setBadge: (n: unknown) => ((badges[project] = n), Promise.resolve()) }))
  const log = (line: string) => void logged.push(line)
  const ctx = {
    log: { debug: log, info: log, warn: log, error: log },
    storage: {
      app: {
        get: (k: string) => Promise.resolve(marks.has(k) ? { value: marks.get(k), revision: '1' } : null),
        set: (k: string, v: unknown) => (marks.set(k, v), Promise.resolve()),
      },
    },
    settings: { watch: (h: Any) => ((onSettings = h), h({ where: 'overlay', agent: 'claude' }), Promise.resolve(reg)) },
    projects: { watch: (h: Any) => (h([{ id: 'p1' }, { id: 'p2' }]), Promise.resolve(reg)) },
    views: {
      list: () => Promise.resolve(views),
      onMessage: (_: string, h: Any) => ((onPage = h), reg),
      watch: (_: string, h: Any) => ((onViews = h), h([]), Promise.resolve(reg)),
    },
    services: {
      collect: (_: string, { project }: Any) => collect?.() ?? Promise.resolve(made.filter((m) => m.projects.includes(project)).map((m) => ({ plugin: m.plugin, version: '1.0' }))),
      on: (_: string, h: Any) => ((onEvent = h), reg),
      use: (_: string, { to }: Any) =>
        new Proxy({}, {
          // deno-lint-ignore require-await -- a throw is a rejection, as over the wire
          get: (_t, method: string) => async (args: Any, options: Any) => made.find((m) => m.plugin === to)!.ask(method, args, options),
        }),
    },
  }
  await plugin.activate(ctx as Any)
  const page = (from: Any = OWNER) => ({ instance: 1, placement: 1, from, post: (m: Any) => (posted.push(m), Promise.resolve()) })
  return {
    ask: (m: unknown, from?: Any) => Promise.resolve(onPage(m, page(from))),
    /** What an ask rejects with, for the person. */
    // deno-lint-ignore require-await -- as above
    no: async (m: unknown, from?: Any) => (async () => onPage(m, page(from)))().then(() => null, (e: Any) => (AgentloftError.is(e) ? [e.code, e.message] : e)),
    emit: (m: Made, event: string, data: Any, project = 'p1') => onEvent(event, data, { principal: { kind: 'plugin', plugin: m.plugin }, project }),
    show: (froms: Any[]) => onViews(froms.map(page)),
    set: (values: Any) => onSettings(values),
    posted,
    logged,
    badges,
    marks,
  }
}
async function until(what: string, so: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((go) => setTimeout(go, 5))) if (await so()) return
  throw new Error(`never: ${what}`)
}
const both = () => [
  new Made('a.mail', 'Mail', [item('m1', { time: '2026-12-28T10:05:00.000Z', from: { name: 'Mira' } }), item('m2'), item('m3', { read: true })]),
  new Made('b.chat', 'Chat', [item('c1', { time: '2026-12-28T10:04:00.000Z' }), item('c2', { read: null })], ['p1']),
]
const ids = (r: Any) => r.rows.map((x: Any) => x.id)
const test = (name: string, run: () => Promise<void>) =>
  Deno.test(name, async () => {
    try {
      await run()
    } finally {
      await plugin.deactivate?.()
    }
  })

test('two sources are one list, by source or all together, and the badges are right with the panel closed', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the badges', () => p.badges.p1 === 3 && p.badges.p2 === 2)
  const seen = await p.ask({ do: 'look' })
  assertEquals(seen.count, 3)
  assertEquals(seen.sources[0], { plugin: 'a.mail', name: 'Mail', scope: 'All', can: ['open', 'setRead', 'content', 'signIn'], state: mail!.state, waiting: false, bad: 0, unread: 2, snoozed: 0, read: 1 })
  assertEquals([seen.sources[1].unread, seen.sources.length], [2, 2])
  // The one without a read state is in the list.
  assertEquals(ids(await p.ask({ do: 'rows', group: 'unread' })), ['m1', 'c1', 'm2', 'c2'])
  assertEquals((await p.ask({ do: 'rows', group: 'unread', source: 'b.chat' })).rows[0], { ...item('c1', { time: '2026-12-28T10:04:00.000Z' }), source: 'b.chat' })
  assertEquals(ids(await p.ask({ do: 'rows', group: 'read' })), ['m3'])
  assertEquals([ids(await p.ask({ do: 'rows', group: 'unread', q: 'MIRA' })), (await p.ask({ do: 'look', q: 'mira' })).sources.map((s: Any) => s.unread)], [['m1'], [1, 0]])
  // The other project has one source.
  assertEquals(ids(await p.ask({ do: 'rows', group: 'unread' }, { ...OWNER, project: 'p2' })), ['m1', 'm2'])
  assertEquals((await p.no({ do: 'open', source: 'b.chat', id: 'c1' }, { ...OWNER, project: 'p2' }))![0], 'refused')
  // An event, once for each project.
  p.show([OWNER])
  for (const project of ['p1', 'p2']) p.emit(mail!, 'items', { was: 1, list: 2, items: [item('m9')] }, project)
  await until('it is told and counted', () => p.posted.some((m) => m.changed) && p.badges.p1 === 4 && p.badges.p2 === 3)
  // Nobody asked for a full text, and nothing was kept or written to a log.
  assertEquals([mail!.of('content').length + chat!.of('content').length, p.marks.size, p.logged], [0, 0, []])
})

test('Mark read: at the source, shown at once, with Undo; a refusal is told and put back', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the list', () => p.badges.p1 === 3)
  p.show([OWNER, { principal: { kind: 'guest', access: 'read' }, project: 'p1' }])
  const { undo } = await p.ask({ do: 'read', source: 'a.mail', id: 'm1', rev: 'm1.1', read: true })
  assertEquals(ids(await p.ask({ do: 'rows', group: 'unread', source: 'a.mail' })), ['m2'])
  await until('the badge', () => p.badges.p1 === 2)
  assertEquals(mail!.of('setRead').map((c) => [c.args, c.options.timeoutMs > 59_000]), [[{ ids: ['m1'], read: true }, true]])
  await p.ask({ do: 'undo', undo })
  await until('it is back', () => p.badges.p1 === 3)
  assertEquals(mail!.of('setRead')[1].args, { ids: ['m1'], read: false })
  assertEquals((await p.no({ do: 'undo', undo }))![1], 'It is too late to undo that.')

  p.posted.length = 0
  mail!.answers.setRead = () => ({ done: [], refused: [{ id: 'm1', reason: 'busy', text: 'Mail asks to wait.' }] })
  await p.ask({ do: 'read', source: 'a.mail', id: 'm1', rev: 'm1.1', read: true })
  await until('it is told', () => p.posted.some((m) => m.told))
  // Once: to the owner's page and not to the guest's.
  assertEquals(p.posted.filter((m) => m.told), [{ told: { source: 'a.mail', id: 'm1', text: 'Mail asks to wait.' } }])
  assertEquals(ids(await p.ask({ do: 'rows', group: 'unread', source: 'a.mail' })), ['m1', 'm2'])
  assertEquals((await p.no({ do: 'read', source: 'b.chat', id: 'c2', rev: 'c2.1', read: true }))![1], 'Chat has no read marks.')
})

test('Undo of “Mark unread”, and a press on an old row, leave an item alone in which something new came', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the list', () => p.badges.p1 === 3)
  p.show([OWNER])
  const { undo } = await p.ask({ do: 'read', source: 'a.mail', id: 'm3', rev: 'm3.1', read: false })
  await until('it is unread', () => p.badges.p1 === 4)
  p.emit(mail!, 'items', { was: 1, list: 9, items: [item('m3', { rev: 'm3.2' })] })
  await p.ask({ do: 'undo', undo })
  await until('it is told', () => p.posted.some((m) => m.told?.text === 'Something new came in it.'))
  assertEquals(await p.no({ do: 'read', source: 'a.mail', id: 'm3', rev: 'm3.1', read: true }), ['refused', 'Something new came in it.'])
  assertEquals([mail!.of('setRead').length, (await p.ask({ do: 'rows', group: 'unread', source: 'a.mail' })).rows.length], [1, 3])
})

test('that no source is on is not said before it is known', async () => {
  const answer = Promise.withResolvers<Any[]>()
  const p = await started([], new Map(), () => answer.promise)
  assertEquals(await p.ask({ do: 'look' }), { count: 0, known: false, sources: [] })
  answer.resolve([])
  await until('it is known', async () => (await p.ask({ do: 'look' })).known)
})

test('Snooze: away until its time or something new, kept over a restart, with Undo', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the list', () => p.badges.p1 === 3)
  const later = new Date(Date.now() + HOUR).toISOString()
  const { undo } = await p.ask({ do: 'snooze', source: 'a.mail', id: 'm1', rev: 'm1.1', until: later })
  await p.ask({ do: 'snooze', source: 'b.chat', id: 'c1', rev: 'c1.1', until: null })
  await until('the badge', () => p.badges.p1 === 1 && p.badges.p2 === 1)
  assertEquals((await p.ask({ do: 'rows', group: 'snoozed' })).rows.map((r: Any) => [r.id, r.until]), [['m1', later], ['c1', null]])
  assertEquals((await p.no({ do: 'snooze', source: 'a.mail', id: 'm2', rev: 'm2.0', until: later }))![1], 'Something new came in it.')
  for (const at of ['2026-12-28T10:00:00.000Z', '2099-01-01T00:00:00.000Z', 'soon', 7, undefined]) {
    assertEquals((await p.no({ do: 'snooze', source: 'a.mail', id: 'm2', rev: 'm2.1', until: at }))![0], 'badParams')
  }
  assertEquals(JSON.stringify([...p.marks.values()]).includes('Title'), false)
  await plugin.deactivate?.()

  const again = await started([mail!, chat!], p.marks)
  await until('the same badge', () => again.badges.p1 === 1)
  again.emit(chat!, 'items', { was: 1, list: 2, items: [item('c1', { rev: 'c1.2' })] })
  await until('the new message brings it back', () => again.badges.p1 === 2)
  // Undo is of this run of the backend.
  assertEquals((await again.no({ do: 'undo', undo }))![0], 'refused')
  const more = await again.ask({ do: 'snooze', source: 'a.mail', id: 'm1', rev: 'm1.1', until: null })
  await again.ask({ do: 'undo', undo: more.undo })
  assertEquals((await again.ask({ do: 'rows', group: 'snoozed' })).rows.map((r: Any) => [r.id, r.until]), [['m1', later]])
})

test('a click goes on to the source: open where the settings say, and the sign-in', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the list', () => p.badges.p1 === 3)
  assertEquals(await p.ask({ do: 'open', source: 'a.mail', id: 'm1' }), null)
  assertEquals(mail!.of('open').map((c) => [c.args, c.options.hand]), [[{ id: 'm1', where: 'overlay', agent: 'claude' }, true]])
  p.set({ where: 'tab', agent: 'codex' })
  // Too late for the click: without it, once.
  mail!.answers.open = (_: Any, o: Any) => {
    if (o.hand) throw new AgentloftError('refused', 'no click', { reason: 'noClick' })
    return null
  }
  await p.ask({ do: 'open', source: 'a.mail', id: 'm1' })
  assertEquals(mail!.of('open').slice(1).map((c) => [c.args.where, c.args.agent, c.options.hand]), [['tab', 'codex', true], ['tab', 'codex', undefined]])
  // What a source says in an error may hold a mail's words: the person gets ours.
  mail!.answers.open = () => {
    throw new AgentloftError('failed', 'Title m1 SECRET')
  }
  assertEquals(await p.no({ do: 'open', source: 'a.mail', id: 'm1' }), ['failed', 'Mail could not open it.'])
  mail!.answers.open = () => {
    throw new AgentloftError('failed', 'gone', { reason: 'notFound' })
  }
  for (const id of ['m1', 'nope', '../x', 7]) assertEquals(await p.no({ do: 'open', source: 'a.mail', id }), ['refused', 'It is no longer in the list.'])

  mail!.state = { state: 'signedOut', text: 'Google ended the sign-in', at: null }
  p.emit(mail!, 'sync', { list: 1, state: mail!.state })
  assertEquals((await p.ask({ do: 'look' })).sources[0].state, mail!.state)
  assertEquals(await p.ask({ do: 'signIn', source: 'a.mail' }), { started: true, state: mail!.state })
  assertEquals(mail!.of('signIn')[0].options.hand, true)
  assertEquals(p.logged, [])
})

test('a guest gets nothing, and what makes no sense does nothing', async () => {
  const [mail, chat] = both()
  const p = await started([mail!, chat!])
  await until('the list', () => p.badges.p1 === 3)
  const asks = [{ do: 'look' }, { do: 'rows', group: 'unread' }, { do: 'open', source: 'a.mail', id: 'm1' }, { do: 'signIn', source: 'a.mail' }]
  for (const from of [{ principal: { kind: 'guest', access: 'read' }, project: 'p1' }, { ...OWNER, guest: 'read' }, { principal: { kind: 'later' }, project: 'p1' }]) {
    for (const m of asks) assertEquals((await p.no(m, from))![0], 'refused')
  }
  for (const m of [null, 7, [], {}, { do: 'delete' }, { do: 'delete', source: 'a.mail', id: 'm1' }, { do: 'read', source: 'a.mail', id: 'm1', rev: 'm1.1', read: 'yes' }, { do: 'undo', undo: {} }]) {
    assertEquals(['refused', 'badParams'].includes((await p.no(m))![0]), true)
  }
  assertEquals(ids(await p.ask({ do: 'rows', group: 'constructor', source: 'nobody' })), [])
  assertEquals(['open', 'signIn', 'setRead'].flatMap((m) => mail!.of(m)).length, 0)
})
