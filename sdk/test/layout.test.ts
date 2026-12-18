// The layout API as a plugin would use it: two clients of a real daemon, built from the sdk's public modules only.
// Client A drives every layout intent (`layout-cases.ts` has a case for each method and each place); client B only
// listens. After each case, B's copy of every project's layout and tabs, built from events alone, must equal a fresh
// `state.sync`. Each refusal is typed and changes nothing, nor does an intent that has nothing to change, and an intent
// answers with the `rev` of the event that holds its change.

import { after, before, describe, it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { Client, ProtocolError } from '@agentloft/sdk/client.ts'
import type { ProjectId, StateSnapshot, TabInfo, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { terminalsOnly, type TerminalLayout as Layout } from '@agentloft/sdk/layout.ts'

import { METHODS, NOOPS, TO, terminalsOf, type Case, type World } from './layout-cases.ts'
import { startDaemon, type Daemon } from './qa/daemon.ts'

type Copy = { layouts: [ProjectId, number, Layout][]; tabs: TabInfo[] }

/** What one client knows of the layouts and tabs, comparable with another's. */
function copyOf(layouts: Iterable<[ProjectId, { rev: number; layout: Layout }]>, tabs: Iterable<TabInfo>): Copy {
  return {
    layouts: [...layouts]
      .map(([p, l]): [ProjectId, number, Layout] => [p, l.rev, l.layout])
      .sort((x, y) => (x[0] < y[0] ? -1 : 1)),
    tabs: [...tabs].sort((x, y) => x.terminal - y.terminal),
  }
}

const fromSync = (s: StateSnapshot): Copy =>
  copyOf(
    s.layouts.map((l) => [l.project, { rev: l.rev, layout: terminalsOnly(l.layout) }]),
    s.tabs,
  )

/** Client B's copy, kept from events only: `layout.changed` replaces a project's layout and its tabs, `terminal.changed`
 * one tab. */
class Follower {
  readonly layouts = new Map<ProjectId, { rev: number; layout: Layout }>()
  readonly tabs = new Map<TerminalId, TabInfo>()
  /** Every `layout.changed` it got, in order. */
  readonly events: { project: ProjectId; rev: number; layout: Layout }[] = []
  readonly #wake = new Set<() => void>()

  constructor(b: Client, snapshot: StateSnapshot) {
    for (const l of snapshot.layouts) this.layouts.set(l.project, { rev: l.rev, layout: terminalsOnly(l.layout) })
    for (const t of snapshot.tabs) this.tabs.set(t.terminal, t)
    b.on('layout.changed', (e) => {
      this.layouts.set(e.project, { rev: e.rev, layout: terminalsOnly(e.layout) })
      for (const [id, t] of this.tabs) if (t.project === e.project) this.tabs.delete(id)
      for (const t of e.tabs) this.tabs.set(t.terminal, t)
      this.events.push({ project: e.project, rev: e.rev, layout: terminalsOnly(e.layout) })
      this.#poke()
    })
    b.on('terminal.changed', (t) => {
      this.tabs.set(t.terminal, t)
      this.#poke()
    })
  }

  copy(): Copy {
    return copyOf(this.layouts, this.tabs.values())
  }

  rev(project: ProjectId): number | undefined {
    return this.layouts.get(project)?.rev
  }

  /** Resolves once `ok()` holds, checked after each event: a wait for a state. If the test's time runs out first, it
   * fails with what B has. */
  until(t: TestContext, what: string, ok: () => boolean): Promise<void> {
    if (ok()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!ok()) return
        this.#wake.delete(check)
        resolve()
      }
      this.#wake.add(check)
      t.signal.addEventListener('abort', () => {
        this.#wake.delete(check)
        reject(new Error(`B never saw ${what}: it has ${JSON.stringify(this.copy())}`))
      })
    })
  }

  #poke(): void {
    for (const check of [...this.#wake]) check()
  }
}

let daemon: Daemon
let a: Client
let b: Client
let follower: Follower
/** Projects made before B connected, one per world: B sees each from its first snapshot on. */
const pool: ProjectId[] = []

const every = (record: Record<string, Case[]>) =>
  Object.entries(record).flatMap(([key, cases]) => cases.map((c) => ({ label: `${key}: ${c.name}`, c })))
const CASES = [...every(METHODS), ...every(TO)]
const REVS = 3

before(async () => {
  daemon = await startDaemon()
  a = await Client.connect(daemon.url, daemon.tokens.owner)
  const worlds = CASES.length * 2 + NOOPS.length + REVS
  for (let i = 0; i < worlds; i++) {
    const folder = join(daemon.dir, `w${i}`)
    mkdirSync(folder)
    pool.push((await a.call('project.add', { folder })).id)
  }
  b = await Client.connect(daemon.url, daemon.tokens.owner)
  follower = new Follower(b, await b.sync())
})

after(async () => {
  a?.close()
  b?.close()
  daemon?.stop()
  await daemon?.exited
})

/** A world on the next project of the pool. */
function world(): World {
  const project = pool.shift()
  if (!project) throw new Error('the pool of projects is used up')
  const layout = async () => {
    const found = (await a.call('state.sync', {})).layouts.find((l) => l.project === project)
    if (!found) throw new Error(`no layout for ${project}`)
    return { rev: found.rev, layout: terminalsOnly(found.layout) }
  }
  return {
    project,
    layout,
    async open(title) {
      const params = { project, launch: { kind: 'shell' as const }, cols: 80, rows: 24 }
      return (await a.call('terminal.open', title ? { ...params, title } : params)).terminal
    },
    async node(terminal) {
      const top = (await layout()).layout.main.find((t) => terminalsOf(t).includes(terminal))
      if (!top || top.kind === 'pane') throw new Error(`${terminal} is not in a split or a group`)
      return top.id
    },
  }
}

/** Waits until B's copy equals a fresh `state.sync`, then checks it field by field for a readable failure. */
async function bFollows(t: TestContext, label: string): Promise<void> {
  const want = fromSync(await a.call('state.sync', {}))
  await follower.until(t, label, () => isDeepStrictEqual(follower.copy(), want))
  assert.deepEqual(follower.copy(), want, label)
}

/** Ends every terminal of a world once its checks are done, and waits for B to follow: one daemon serves the whole file,
 * and macOS has a few hundred ptys in all, shared with the files that run beside this one. */
async function done(t: TestContext, w: World, label: string): Promise<void> {
  const tabs = (await a.call('state.sync', {})).tabs.filter((x) => x.project === w.project)
  for (const x of tabs) await a.call('terminal.close', { terminal: x.terminal })
  // A close's answer may come before the tab is gone (no order between an answer and its events): B's events say when.
  await follower.until(t, `${label}: its tabs closed`, () => ![...follower.tabs.values()].some((x) => x.project === w.project))
  await bFollows(t, `${label}, closed`)
}

/** B has seen the project at `rev`. */
const bAt = (t: TestContext, project: ProjectId, rev: number) =>
  follower.until(t, `${project} at rev ${rev}`, () => follower.rev(project) === rev)

/** After something that must change nothing: a barrier (a shell opened, one layout change) reaches B as the very next
 * `layout.changed` of the project, with the next `rev`. */
async function nothingSent(t: TestContext, w: World, rev: number, label: string): Promise<void> {
  const from = follower.events.length
  await w.open('barrier')
  await bAt(t, w.project, rev + 1)
  const since = follower.events.slice(from).filter((e) => e.project === w.project)
  assert.deepEqual(
    since.map((e) => e.rev),
    [rev + 1],
    `${label}: B got an event before the barrier`,
  )
}

describe('the layout API through the public client', () => {
  it('the second client follows every intent', { timeout: 120_000 }, async (t) => {
    for (const { label, c } of CASES) {
      const w = world()
      await c.run(a, w)
      await bFollows(t, label)
      if (c.refused) {
        await c.refused.run(a, w).catch(() => {})
        await bFollows(t, `${label}, then refused`)
      }
      await done(t, w, label)
    }
  })

  it('every refusal is typed and changes nothing', { timeout: 120_000 }, async (t) => {
    const kinds = new Set<string>()
    for (const { label, c } of CASES) {
      if (!c.refused) continue
      const w = world()
      await c.run(a, w)
      const { rev } = await w.layout()
      await bAt(t, w.project, rev)
      const { code, why } = c.refused
      await assert.rejects(c.refused.run(a, w), (e: unknown) => {
        assert.ok(e instanceof ProtocolError, `${label}: ${String(e)}`)
        assert.equal(e.code, code, `${label}: ${e.message}`)
        assert.equal(e.refusal?.kind, why, `${label}: the typed refusal`)
        return true
      })
      if (why) kinds.add(why)
      assert.equal((await w.layout()).rev, rev, `${label}: rev`)
      await nothingSent(t, w, rev, label)
      await done(t, w, label)
    }
    // Every kind a client can meet on purpose; `gone` is only a race, tested in Rust.
    assert.deepEqual([...kinds].sort(), ['full', 'nested', 'noHost'])

    for (const n of NOOPS) {
      const w = world()
      await n.setup(a, w)
      const { rev } = await w.layout()
      await bAt(t, w.project, rev)
      const answer = await n.run(a, w)
      assert.equal(answer.rev, rev, `${n.name}: the answer is the current rev`)
      assert.equal((await w.layout()).rev, rev, `${n.name}: rev`)
      await nothingSent(t, w, rev, n.name)
      await done(t, w, n.name)
    }
  })

  it('an intent answers with its own rev', { timeout: 60_000 }, async (t) => {
    // Each answer's rev is the event that holds the change, and the event before it does not hold it.
    const check = async (w: World, label: string, answer: { rev: number }, holds: (l: Layout) => boolean) => {
      await bAt(t, w.project, answer.rev)
      const mine = follower.events.filter((e) => e.project === w.project)
      const at = mine.find((e) => e.rev === answer.rev)
      assert.ok(at, `${label}: B got the event with rev ${answer.rev}`)
      assert.ok(holds(at.layout), `${label}: the event with the answer's rev holds the change`)
      const earlier = mine.filter((e) => e.rev < answer.rev).at(-1)
      if (earlier) assert.ok(!holds(earlier.layout), `${label}: the event before it does not`)
      assert.deepEqual(at.layout, (await w.layout()).layout, `${label}: it is the layout now`)
    }

    const w1 = world()
    const [t1, t2] = [await w1.open('t1'), await w1.open('t2')]
    const moved = await a.call('layout.move', {
      project: w1.project,
      item: { kind: 'terminal', terminal: t2 },
      to: { kind: 'beside', pane: t1, side: 'right' },
    })
    await check(w1, 'move', moved, (l) => l.main.length === 1 && l.main[0]!.kind === 'split')

    const w2 = world()
    const [u1, u2] = [await w2.open('u1'), await w2.open('u2')]
    await a.call('layout.move', {
      project: w2.project,
      item: { kind: 'terminal', terminal: u2 },
      to: { kind: 'into', target: { kind: 'terminal', terminal: u1 } },
    })
    const node = await w2.node(u1)
    const named = await a.call('layout.rename', { project: w2.project, node, name: 'pair' })
    await check(w2, 'rename', named, (l) => l.main[0]!.kind === 'group' && l.main[0]!.name === 'pair')

    const dissolved = await a.call('layout.dissolve', { project: w2.project, node })
    await check(w2, 'dissolve', dissolved, (l) => l.main.every((x) => x.kind === 'pane'))

    // Two clients' intents interleave; each still gets its own rev.
    const w3 = world()
    const [v1, v2, v3] = [await w3.open('v1'), await w3.open('v2'), await w3.open('v3')]
    const [first, second] = await Promise.all([
      a.call('layout.move', {
        project: w3.project,
        item: { kind: 'terminal', terminal: v3 },
        to: { kind: 'dock', where: 'bottom' },
      }),
      b.call('layout.move', {
        project: w3.project,
        item: { kind: 'terminal', terminal: v2 },
        to: { kind: 'beside', pane: v1, side: 'down' },
      }),
    ])
    assert.notEqual(first.rev, second.rev)
    await bAt(t, w3.project, Math.max(first.rev, second.rev))
    const holdsDock = follower.events.find((e) => e.project === w3.project && e.rev === first.rev)!.layout
    const holdsSplit = follower.events.find((e) => e.project === w3.project && e.rev === second.rev)!.layout
    assert.ok(holdsDock.bottom.some((d) => d.terminal === v3))
    assert.ok(holdsSplit.main.some((x) => x.kind === 'split'))
  })
})
