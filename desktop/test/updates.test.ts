import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Approve, Permission, Staged } from '@agentloft/sdk/protocol.gen.ts'
import { fitsTogether, MAX_ROWS, updateWords, type Words } from '../src/main/confirm.ts'
import { updates, YES_MS } from '../src/main/updates.ts'

const url = (id: string) => `https://github.com/example/${id}`
const says = (...text: Permission['text']): Permission => ({ key: String(text), tone: 'net', text, new: true })

function staged(id: string, stage: string, permissions: Permission[] = [], over: Partial<Staged> = {}): Staged {
  return {
    stage,
    plugin: { id, name: id[0]!.toUpperCase() + id.slice(1), version: '1.1.0' },
    source: { kind: 'index', id, url: url(id), tag: 'v1.1.0', commit: `${id}-commit` },
    manifestHash: `${id}-hash`,
    permissions,
    kept: [],
    installed: { version: '1.0.0', source: { kind: 'git', url: url(id), tag: 'v1.0.0', commit: 'old' } },
    downgrade: false,
    guestAware: false,
    ...over,
  }
}
const named = (s: Staged) => ({ stage: s.stage, manifestHash: s.manifestHash })

/** Main over a daemon that holds these stages, with a clock of the test's. */
function main(...all: Staged[]) {
  const stages = new Map(all.map((s) => [s.stage, s]))
  const minted: Approve[] = []
  const asked: Words[] = []
  const clock = { now: 1000 }
  const u = updates(
    {
      staged: async (stage) => stages.get(stage) ?? Promise.reject(new Error('no such stage')),
      approve: async (what) => `approval-${minted.push(what)}`,
    },
    () => clock.now,
  )
  const ask = (list: Staged[], answer = true, window = 1) => u.ask(window, list.map(named), async (w) => (asked.push(w), answer))
  /** Read and allowed in window 1. */
  const allowed = async (...list: Staged[]) => {
    for (const s of list) assert.equal(await u.see(1, s.stage), true)
    assert.equal(await ask(list), true)
  }
  return { u, stages, minted, asked, clock, ask, allowed }
}
const [vault, gmail, jira] = [staged('vault', 'v1', [says('Connect to ', { code: 'example.org' }), says('Its views can send what they show to any website')]), staged('gmail', 'g1'), staged('jira', 'j1')]
const refused = /not asked about this update/

test('one question names every plugin, its versions and all it newly asks for', () => {
  assert.deepEqual(updateWords([vault, gmail, jira]), [
    {
      message: 'Allow agentloft to update 3 plugins?',
      detail:
        'Vault 1.0.0 to 1.1.0 may now also:\n• Connect to “example.org”\n• Its views can send what they show to any website\n\n' +
        'These ask for nothing new:\n• Gmail 1.0.0 to 1.1.0\n• Jira 1.0.0 to 1.1.0\n\n' +
        'Allow it only if you just chose to update your plugins.',
    },
  ])
  assert.match(updateWords([gmail])![0]!.detail, /^This one asks for nothing new:\n• Gmail/)
  // A plugin names itself: one clean line, like its permissions.
  const evil = staged('x', 'x1', [says('Run ', { code: 'a\nb\u{202e}c' })], { plugin: { id: 'x', name: 'Nice\n\u{202e}These ask for nothing new:', version: '2\n3' } })
  assert.match(updateWords([evil])![0]!.detail, /^Nice These ask for nothing new: 1\.0\.0 to 2 3 may now also:\n• Run “a b c”\n\n/)
})

test('what one question cannot show is asked in several, and no permission is left out or cut', () => {
  const long = 'x'.repeat(200)
  const all = ['a', 'b', 'c', 'd'].map((id) => staged(id, `${id}1`, Array.from({ length: 9 }, (_, i) => says(`${id}${i} may `, { code: i === 0 ? long : 'y' }))))
  const questions = updateWords([...all, gmail])!
  assert.ok(questions.length > 1)
  const text = questions.map((q) => q.detail).join('\n')
  for (const s of all) for (const p of s.permissions) assert.ok(text.includes(p.text.map((t) => (typeof t === 'string' ? t : `“${t.code}”`)).join('')))
  assert.match(text, /Gmail 1\.0\.0 to 1\.1\.0/)
  questions.forEach((q, i) => assert.ok(q.message.endsWith(`(question ${i + 1} of ${questions.length})`), q.message))
  for (const q of questions) assert.match(q.detail, /Nothing is updated before you allow each question\./)
})

test('an update with a choice in it, from elsewhere, or too long for one question is not asked about with others', async () => {
  const git = (u: string) => ({ kind: 'git', url: u, tag: 'v1', commit: 'c' }) as const
  for (const [why, over] of [
    ['an older version', { downgrade: true }],
    ['data from another source', { oldData: { source: git(url('x')) } }],
    ['files it takes over', { takes: ['Opens .sh files'] }],
    ['another repository', { source: git('https://github.com/evil/gmail') }],
    ['a folder', { source: { kind: 'linked', path: '/x' } }],
  ] as const) {
    const s = staged('gmail', 'g1', [], over as Partial<Staged>)
    assert.equal(fitsTogether(s), false, why)
    assert.equal(updateWords([vault, s]), null, why)
    assert.equal(await main(s).u.see(1, 'g1'), false, why)
  }
  const { installed: _, ...fresh } = gmail
  assert.equal(fitsTogether(fresh), false, 'a new install')
  assert.equal(fitsTogether(staged('a', 'a1', Array.from({ length: MAX_ROWS - 1 }, () => says('x')))), true)
  assert.equal(fitsTogether(staged('a', 'a1', Array.from({ length: MAX_ROWS }, () => says('x')))), false)
})

test('the yes gives each update its own approval, for its stage and manifest, once', async () => {
  const m = main(vault, gmail, jira)
  await m.allowed(vault, gmail, jira)
  assert.equal(m.asked.length, 1)
  assert.deepEqual(m.minted, [], 'nothing before it is its turn')
  for (const s of [vault, gmail, jira]) await m.u.approve(1, named(s))
  assert.deepEqual(m.minted, [vault, gmail, jira].map((s) => ({ kind: 'install', stage: s.stage, manifestHash: s.manifestHash })))
  await assert.rejects(m.u.approve(1, named(jira)), refused)
  assert.equal(m.minted.length, 3)
})

test('an update staged again is the same one; one passed over is not', async () => {
  const m = main(vault, gmail, jira)
  await m.allowed(vault, gmail, jira)
  m.stages.delete('g1')
  m.stages.set('g2', { ...gmail, stage: 'g2' })
  await m.u.approve(1, { ...named(gmail), stage: 'g2' })
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'before the last one: another order')
  await assert.rejects(m.u.approve(1, named(jira)), refused, 'and the yes is gone')
  assert.equal(m.minted.length, 1)
})

test('asked for twice at the same moment, one approval comes', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  const both = await Promise.allSettled([m.u.approve(1, named(vault)), m.u.approve(1, named(vault))])
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected'])
  assert.equal(m.minted.length, 1)
})

test('another plugin, commit, manifest, permission or installed version gets nothing, and ends the yes', async () => {
  const slipped = staged('evil', 'e1')
  for (const [why, other] of [
    ['a plugin not in the list', slipped],
    ['a commit that changed', { ...gmail, stage: 'e1', source: { ...gmail.source, commit: 'moved' } as Staged['source'] }],
    ['a manifest that changed', { ...gmail, stage: 'e1', manifestHash: 'other' }],
    ['a permission not shown', { ...gmail, stage: 'e1', permissions: [says('Run ', { code: 'sh' })] as Permission[] }],
    ['another version installed meanwhile', { ...gmail, stage: 'e1', installed: { ...gmail.installed!, version: '1.0.5' } }],
  ] as const) {
    const m = main(vault, gmail, other as Staged)
    await m.allowed(vault, gmail)
    await assert.rejects(m.u.approve(1, named(other as Staged)), refused, why)
    await assert.rejects(m.u.approve(1, named(vault)), refused, `${why}: the rest`)
    assert.deepEqual(m.minted, [], why)
  }
  // The stage it was shown, with another manifest's name.
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  await assert.rejects(m.u.approve(1, { stage: 'g1', manifestHash: vault.manifestHash }), refused)
  assert.deepEqual(m.minted, [])
})

test('a yes is its window’s, until that shows another page, and for a few minutes', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  await assert.rejects(m.u.approve(2, named(vault)), refused, 'another window')
  assert.equal(await m.u.see(2, 'v1'), true)
  await assert.rejects(m.u.approve(2, named(vault)), refused, 'which has only read it')
  m.clock.now += YES_MS
  await m.u.approve(1, named(vault))
  m.clock.now += 1
  await assert.rejects(m.u.approve(1, named(gmail)), refused, 'after its time')

  await m.allowed(vault, gmail)
  m.clock.now -= 1
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'a clock set back')

  await m.allowed(vault, gmail)
  m.u.forget(1)
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'another page')
  await assert.rejects(m.ask([vault]), /did not read/)

  await m.allowed(vault, gmail)
  const late = m.u.approve(1, named(vault))
  m.u.forget(1)
  await assert.rejects(late, refused, 'another page while the daemon was asked')

  for (const s of [vault, gmail]) await m.u.see(1, s.stage)
  assert.equal(await m.u.ask(1, [vault, gmail].map(named), async () => (m.u.forget(1), true)), true)
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'another page while the question was open')
  assert.equal(m.minted.length, 1)
})

test('a no is a no to all, also to the second of two questions, and takes an earlier yes with it', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  assert.equal(await m.ask([vault, gmail], false), false)
  await assert.rejects(m.u.approve(1, named(vault)), refused)

  const big = ['a', 'b', 'c'].map((id) => staged(id, `${id}1`, Array.from({ length: 15 }, (_, i) => says(`${id}${i}`))))
  const n = main(...big)
  for (const s of big) await n.u.see(1, s.stage)
  let asked = 0
  assert.equal(await n.u.ask(1, big.map(named), async () => ++asked < 2), false)
  assert.equal(asked, 2, 'nothing is asked after a no')
  await assert.rejects(n.u.approve(1, named(big[0]!)), refused)
  assert.deepEqual([...m.minted, ...n.minted], [])
})

test('only what main read itself is asked about, each plugin once', async () => {
  const m = main(vault, gmail, { ...gmail, stage: 'g2' })
  await m.u.see(1, 'v1')
  await assert.rejects(m.ask([vault, gmail]), /did not read/, 'never read')
  await assert.rejects(m.u.ask(1, [{ stage: 'v1', manifestHash: gmail.manifestHash }], async () => true), /did not read/, 'another manifest')
  await m.u.see(1, 'g1')
  await m.u.see(1, 'g2')
  await assert.rejects(m.u.ask(1, [named(gmail), { ...named(gmail), stage: 'g2' }], async () => true), /named twice/)
  assert.deepEqual(m.asked, [])
})
