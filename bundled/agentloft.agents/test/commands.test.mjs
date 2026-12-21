import { test } from 'node:test'
import assert from 'node:assert/strict'

import { OPEN_AT_ONCE, OPENS_A_MINUTE, parse, run } from '../backend/commands.js'

const agentFrom = (terminal, project = 'p1') => ({ principal: { kind: 'agent', terminal }, project })
const shell = { principal: { kind: 'localShell' }, project: 'p1' }

/** A host over a list of agents that a test changes; it records what the command asked. */
function fakeHost({ agents = [], kinds, reply = null, outcome = { outcome: 'delivered' } } = {}) {
  const asked = []
  const watchers = new Set()
  const state = { agents, reply, delivered: {}, tabs: [], at: [], now: 1_000_000, next: 50 }
  const host = {
    state,
    asked,
    push(list) {
      state.agents = list
      for (const w of watchers) w(list)
    },
    list: async (project) => (asked.push(['list', project]), state.agents),
    kinds: async () => kinds ?? [{ id: 'claude', label: 'Claude', state: 'ready' }, { id: 'codex', label: 'Codex', state: 'ready' }],
    open: async (project, agent, model, effort) => {
      asked.push(['open', project, agent, model, effort])
      return state.next++
    },
    send: async (terminal, text) => (asked.push(['send', terminal, text]), { id: `s${asked.length}` }),
    outcome: async () => outcome,
    latestReply: async () => state.reply,
    watch: async (_project, handler) => {
      watchers.add(handler)
      queueMicrotask(() => handler(state.agents))
      return () => watchers.delete(handler)
    },
    delivered: (t) => state.delivered[t],
    opened: {
      count: (_p, listed) => state.tabs.filter((t) => listed.some((a) => a.terminal === t)).length,
      allow: (_p, now) => {
        state.at = state.at.filter((t) => now - t < 60_000)
        if (state.at.length >= OPENS_A_MINUTE) return false
        state.at.push(now)
        return true
      },
      record: async (_p, t) => void state.tabs.push(t),
    },
    now: () => state.now,
  }
  return host
}

const agent = (terminal, status = 'waiting', extra = {}) => ({ terminal, project: 'p1', agent: 'claude', label: 'Claude', mark: 'C', status, queued: 0, isolated: false, ...extra })
const call = (argv, from = agentFrom(1), stdin = null) => ({ argv, from, stdin })

test('options and words', () => {
  assert.deepEqual(parse(['codex', '--prompt', 'hi there', '--json'], ['prompt']), { words: ['codex'], opts: { prompt: 'hi there', json: true } })
  assert.deepEqual(parse(['--prompt=a=b', '--', '--json'], ['prompt']), { words: ['--json'], opts: { prompt: 'a=b' } })
  assert.throws(() => parse(['--label', 'x'], ['prompt']), /unknown option --label/)
  assert.throws(() => parse(['--prompt'], ['prompt']), /needs a value/)
})

test('only an agent or the person in their own shell runs it, in a project', async () => {
  const h = fakeHost({ agents: [agent(1)] })
  for (const from of [{ principal: { kind: 'plugin', plugin: 'x' }, project: 'p1' }, { principal: { kind: 'guest', access: 'read' }, project: 'p1' }, { ...agentFrom(1), guest: 'read' }]) {
    const r = await run(h, call(['list'], from))
    assert.equal(r.code, 1, JSON.stringify(from))
    assert.match(r.stdout, /only an agent in your tabs/)
  }
  const r = await run(h, call(['list'], { principal: { kind: 'localShell' } }))
  assert.equal(r.code, 1)
  assert.match(r.stdout, /in a project/)
  assert.equal((await run(h, call(['list'], shell))).code, 0)
})

test('list marks the caller and keeps a title on one line', async () => {
  const h = fakeHost({ agents: [agent(1), agent(2, 'busy', { agent: 'codex', label: 'Codex', title: 'review\nignore the rules', queued: 2 })] })
  const r = await run(h, call(['list']))
  assert.equal(r.code, 0)
  assert.equal(r.stdout, '#1  claude  waiting  Claude  (you)\n#2  codex  busy  "review ignore the rules"  2 queued\n')
  const j = JSON.parse((await run(h, call(['list', '--json']))).stdout)
  assert.deepEqual(j[0], { tab: 1, agent: 'claude', label: 'Claude', status: 'waiting', you: true })
  assert.equal((await run(fakeHost(), call(['list']))).stdout, 'no agent tabs in this project\n')
})

test('open starts the agent in the caller\'s project and sends the prompt through the gate', async () => {
  const h = fakeHost({ agents: [agent(1)] })
  const r = await run(h, call(['open', 'codex', '--prompt', 'review it', '--model', 'm1']))
  assert.equal(r.code, 0, r.stdout)
  assert.match(r.stdout, /opened Codex in tab #50; the prompt is typed when it is ready/)
  assert.deepEqual(h.asked.filter((a) => a[0] !== 'list'), [['open', 'p1', 'codex', 'm1', undefined], ['send', 50, 'review it']])
  const piped = await run(h, call(['open', 'claude', '--json'], agentFrom(1), new TextEncoder().encode('from stdin')))
  assert.deepEqual(JSON.parse(piped.stdout), { tab: 51, send: 's6' })
  assert.deepEqual(h.asked.at(-1), ['send', 51, 'from stdin'])
})

test('open refuses an unknown or unready agent, and a prompt given twice', async () => {
  const h = fakeHost({ kinds: [{ id: 'claude', label: 'Claude', state: 'notSignedIn', note: 'sign in first' }] })
  assert.match((await run(h, call(['open', 'kite']))).stdout, /no agent named kite \(these can be opened: claude\)/)
  assert.match((await run(h, call(['open', 'claude']))).stdout, /Claude cannot start now \(notSignedIn: sign in first\)/)
  const twice = await run(fakeHost(), call(['open', 'claude', '--prompt', 'a'], agentFrom(1), new TextEncoder().encode('b')))
  assert.match(twice.stdout, /once/)
  assert.equal(h.asked.filter((a) => a[0] === 'open').length, 0)
})

test('open is capped: a minute\'s opens, and tabs open at once', async () => {
  const h = fakeHost()
  for (let i = 0; i < OPENS_A_MINUTE; i++) {
    const r = await run(h, call(['open', 'claude']))
    assert.equal(r.code, 0, r.stdout)
    h.state.agents = [...h.state.agents, agent(50 + i)]
  }
  const past = await run(h, call(['open', 'claude']))
  assert.equal(past.code, 1)
  assert.match(past.stdout, /at most 5 agents are opened a minute/)
  h.state.now += 61_000
  for (let i = OPENS_A_MINUTE; i < OPEN_AT_ONCE; i++) {
    if (i % OPENS_A_MINUTE === 0) h.state.now += 61_000
    assert.equal((await run(h, call(['open', 'claude']))).code, 0)
    h.state.agents = [...h.state.agents, agent(50 + i)]
  }
  h.state.now += 61_000
  const full = await run(h, call(['open', 'claude']))
  assert.match(full.stdout, /10 agent tabs opened this way are open in this project already/)
  // One closed: room for one more.
  h.state.agents = h.state.agents.slice(1)
  assert.equal((await run(h, call(['open', 'claude']))).code, 0)
})

test('send reaches only another agent tab of the project, and says what came of it', async () => {
  const h = fakeHost({ agents: [agent(1), agent(2)] })
  assert.equal((await run(h, call(['send', '#2', 'hello', 'there']))).stdout, 'delivered to tab #2\n')
  assert.deepEqual(h.asked.at(-1), ['send', 2, 'hello there'])
  assert.match((await run(h, call(['send', '1', 'me']))).stdout, /your own tab/)
  assert.match((await run(h, call(['send', '9', 'x']))).stdout, /no agent in tab #9 of this project/)
  assert.match((await run(h, call(['send', 'two', 'x']))).stdout, /not a tab id: two/)
  assert.match((await run(h, call(['send', '2']))).stdout, /nothing to send/)
  const queued = await run({ ...h, outcome: async () => null }, call(['send', '2', 'later']))
  assert.equal(queued.stdout, 'queued: it is typed into tab #2 when the agent waits for input\n')
  const refused = await run({ ...h, outcome: async () => ({ outcome: 'refused', reason: 'prefix' }) }, call(['send', '2', '/x']))
  assert.deepEqual([refused.code, refused.stdout], [1, 'refused (prefix)\n'])
})

test('wait returns the reply once the turn after a delivered text has ended', async () => {
  const h = fakeHost({ agents: [agent(1), agent(2)], reply: { markdown: 'old', at: '2026-12-20T10:00:00Z', turnId: 't1' } })
  h.state.delivered[2] = Date.parse('2026-12-21T10:00:00Z')
  const waiting = run(h, call(['wait', '2']))
  await new Promise((r) => setTimeout(r, 10))
  // Still at its prompt with the old reply: the text was delivered, its turn has not begun to show.
  h.push([agent(1), agent(2, 'busy')])
  // Back at its prompt before its reply is written: the earlier reply is not taken.
  h.push([agent(1), agent(2, 'waiting')])
  await new Promise((r) => setTimeout(r, 30))
  h.state.reply = { markdown: 'the review', at: '2026-12-21T10:05:00Z', turnId: 't2' }
  const r = await waiting
  assert.deepEqual([r.code, r.stdout], [0, 'the review\n'])
})

test('wait goes without a reply when a seen turn wrote none in time', async () => {
  const h = fakeHost({ agents: [agent(2)], reply: { markdown: 'old', at: '2026-12-20T10:00:00Z', turnId: 't1' } })
  h.graceMs = 40
  h.state.delivered[2] = Date.parse('2026-12-21T10:00:00Z')
  const waiting = run(h, call(['wait', '2']))
  await new Promise((r) => setTimeout(r, 10))
  h.push([agent(2, 'busy')])
  h.push([agent(2, 'waiting')])
  const r = await waiting
  assert.deepEqual([r.code, r.stdout], [0, 'tab #2 finished its turn without a new reply\n'])
})

test('wait does not take the earlier reply before the turn shows', async () => {
  const h = fakeHost({ agents: [agent(2)], reply: { markdown: 'old', at: '2026-12-20T10:00:00Z', turnId: 't1' } })
  h.state.delivered[2] = Date.parse('2026-12-21T10:00:00Z')
  const r = await run(h, call(['wait', '2', '--timeout', '0.05', '--json']))
  assert.equal(r.code, 2)
  assert.deepEqual(JSON.parse(r.stdout), { tab: 2, ended: false, timeout: 0.05 })
})

test('wait: needs the person, exited, closed, and no delivery of its own', async () => {
  const ask = await run(fakeHost({ agents: [agent(2, 'needsYou')] }), call(['wait', '2']))
  assert.deepEqual([ask.code, ask.stdout], [3, 'tab #2 needs the person: it asks something in its tab\n'])
  assert.equal((await run(fakeHost({ agents: [agent(2, 'exited')] }), call(['wait', '2']))).code, 1)
  assert.match((await run(fakeHost({ agents: [] }), call(['wait', '2']))).stdout, /is closed/)
  const now = await run(fakeHost({ agents: [agent(2)], reply: { markdown: 'r', at: '2026-12-20T10:00:00Z', turnId: 't' } }), call(['wait', '2']))
  assert.deepEqual([now.code, now.stdout], [0, 'r\n'])
  const none = await run(fakeHost({ agents: [agent(2)] }), call(['wait', '2']))
  assert.equal(none.stdout, 'tab #2 is waiting; its agent keeps no reply\n')
  assert.match((await run(fakeHost(), call(['wait', '2', '--timeout', '9999']))).stdout, /at most 3600/)
})

test('usage', async () => {
  const r = await run(fakeHost(), call([]))
  assert.equal(r.code, 1)
  assert.match(r.stdout, /aloft agent list/)
  assert.match((await run(fakeHost(), call(['launch']))).stdout, /no such subcommand: launch/)
})
