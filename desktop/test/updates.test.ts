import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Approve, Permission, Staged } from '@agentloft/sdk/protocol.gen.ts'
import { fitsTogether, MAX_ROWS, rows, updateWords, type Words } from '../src/main/confirm.ts'
import { APPROVAL_MS, SEEN_MS, updates, YES_MS } from '../src/main/updates.ts'

const url = (id: string) => `https://github.com/example/${id}`
const says = (...text: Permission['text']): Permission => ({ key: String(text), tone: 'net', text, new: true })
const many = (n: number, id = '') => Array.from({ length: n }, (_, i) => says(`${id}${i}`))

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
        'Vault (vault) 1.0.0 to 1.1.0 may now also:\n• Connect to “example.org”\n• Its views can send what they show to any website\n\n' +
        'These ask for nothing new:\n• Gmail (gmail) 1.0.0 to 1.1.0\n• Jira (jira) 1.0.0 to 1.1.0\n\n' +
        'Allow it only if you just chose to update your plugins.',
    },
  ])
  assert.match(updateWords([gmail])![0]!.detail, /^This one asks for nothing new:\n• Gmail \(gmail\)/)
})

test('the daemon’s warning beside a permission is in the question, and counted', () => {
  const net = { ...says('Reach the server you choose in its settings'), more: 'It may be on your own computer or local network.' }
  assert.match(updateWords([staged('gmail', 'g1', [net])])![0]!.detail, /^Gmail \(gmail\) 1\.0\.0 to 1\.1\.0 may now also:\n• Reach the server you choose in its settings\n {3}It may be on your own computer or local network\.\n\n/)
  // Its indentation too: a line that is full with it goes on in the next row.
  const more = 'It may be on this computer or in network'
  const count = (text: string) => rows({ message: '', detail: text }) - 1
  assert.deepEqual([more, ` ${more}`, `   ${more}`, `   ${more.slice(3)}`].map(count), [1, 2, 2, 1])
  assert.equal(fitsTogether(staged('a', 'a1', many(12))), true)
  assert.equal(fitsTogether(staged('a', 'a1', many(12).map((p) => ({ ...p, more: 'It may be on your own computer or local network.' })))), false)
})

test('nothing in a question is cut, and no two different things look alike in it', () => {
  const text = (s: Staged) => updateWords([s])![0]!.detail
  // Another plugin of the same name, and a version longer than most.
  const long = `2.0.0-${'rc.'.repeat(20)}9`
  assert.ok(text(staged('gmail', 'g1', [], { plugin: { id: 'evil.gmail', name: 'Gmail', version: long } })).includes(`• Gmail (evil.gmail) 1.0.0 to ${long}\n`))
  const runs = (code: string) => text(staged('x', 'x1', [says('Run ', { code })]))
  const alike = ['/opt/my tool', '/opt/my  tool', '/opt/my\u{a0}tool', '/opt/my tool ', '/opt/m\u{443} tool', '/opt/my\u{200b} tool', '/opt/my\ntool', '/opt/my\\u{a0}tool', '/opt/my” and “tool']
  assert.equal(new Set(alike.map(runs)).size, alike.length)
  assert.match(runs(alike[0]!), /• Run “\/opt\/my tool”\n/)
  assert.match(runs(alike[1]!), /• Run “\/opt\/my\\u\{20\}\\u\{20\}tool”\n/)
  assert.match(runs(alike[4]!), /• Run “\/opt\/m\\u\{443\} tool”\n/)
  assert.match(runs(alike[8]!), /• Run “\/opt\/my\\u\{201d\} and \\u\{201c\}tool”\n/)
  // A plugin names itself: one line, whatever is in it.
  const evil = staged('x', 'x1', [says('Run ', { code: 'a\nb\u{202e}c' })], { plugin: { id: 'x', name: 'Nice\n\u{202e}These ask for nothing new:', version: '2\n3' } })
  assert.match(updateWords([evil])![0]!.detail, /^Nice\\u\{a\}\\u\{202e\}These ask for nothing new: \(x\) 1\.0\.0 to 2\\u\{a\}3 may now also:\n• Run “a\\u\{a\}b\\u\{202e\}c”\n\n/)
})

test('what one question cannot show is asked in several, and no permission is left out or cut', () => {
  const long = 'x'.repeat(200)
  const all = ['a', 'b', 'c', 'd'].map((id) => staged(id, `${id}1`, Array.from({ length: 9 }, (_, i) => says(`${id}${i} may `, { code: i === 0 ? long : 'y' }))))
  const questions = updateWords([...all, gmail])!
  assert.ok(questions.length > 1)
  const text = questions.map((q) => q.detail).join('\n')
  for (const s of all) for (const p of s.permissions) assert.ok(text.includes(p.text.map((t) => (typeof t === 'string' ? t : `“${t.code}”`)).join('')))
  assert.match(text, /Gmail \(gmail\) 1\.0\.0 to 1\.1\.0/)
  questions.forEach((q, i) => assert.ok(q.message.endsWith(`(question ${i + 1} of ${questions.length})`), q.message))
  for (const q of questions) assert.match(q.detail, /Nothing is updated before you allow each question\./)
  // The whole text counts, its headings and empty lines too: many short ones are no longer than a few long ones.
  const short = updateWords(Array.from({ length: 70 }, (_, i) => staged(`p${i}`, `s${i}`, i % 2 ? many(1) : [])))!
  assert.ok(short.length > 1)
  for (const q of [...questions, ...short]) assert.ok(rows(q) <= MAX_ROWS && `${q.message}\n${q.detail}`.split('\n').length <= MAX_ROWS, q.detail)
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
  assert.equal(fitsTogether(staged('a', 'a1', many(MAX_ROWS))), false)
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

test('asked for twice at the same moment, none comes and the yes is gone', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  const both = await Promise.allSettled([m.u.approve(1, named(vault)), m.u.approve(1, named(vault))])
  assert.deepEqual(both.map((r) => r.status), ['rejected', 'rejected'])
  await assert.rejects(m.u.approve(1, named(gmail)), refused)
  assert.equal(m.minted.length, 0)
})

test('one that cannot be read ends the yes', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  m.stages.delete('v1')
  await assert.rejects(m.u.approve(1, named(vault)), /no such stage/)
  await assert.rejects(m.u.approve(1, named(gmail)), refused)
  assert.deepEqual(m.minted, [])
})

test('the yes is good in the order of the question, whatever order the page named them in', async () => {
  const m = main(vault, gmail, jira)
  await m.allowed(gmail, vault, jira)
  assert.match(m.asked[0]!.detail, /^Vault[^]*Gmail[^]*Jira/)
  for (const s of [vault, gmail, jira]) await m.u.approve(1, named(s))
  assert.equal(m.minted.length, 3)
  await m.allowed(gmail, vault, jira)
  await m.u.approve(1, named(gmail))
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'shown before it')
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
  // An approval lasts for a while itself: none is given that would outlive the yes.
  m.clock.now += YES_MS - APPROVAL_MS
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
  assert.equal(await m.u.ask(1, [vault, gmail].map(named), async () => (m.u.forget(1), true)), false)
  await assert.rejects(m.u.approve(1, named(vault)), refused, 'another page while the question was open')
  assert.equal(m.minted.length, 1)
})

test('a no is a no to all, also to the second of two questions, and takes an earlier yes with it', async () => {
  const m = main(vault, gmail)
  await m.allowed(vault, gmail)
  for (const s of [vault, gmail]) await m.u.see(1, s.stage)
  assert.equal(await m.ask([vault, gmail], false), false)
  await assert.rejects(m.u.approve(1, named(vault)), refused)

  const big = ['a', 'b', 'c'].map((id) => staged(id, `${id}1`, many(15, id)))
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
  await assert.rejects(m.u.ask(1, [named(gmail), { ...named(gmail), stage: 'g2' }], async () => true), /did not read/, 'two of one plugin')
  await assert.rejects(m.u.ask(1, [vault, vault].map(named), async () => true), /did not read/, 'one twice')
  assert.deepEqual(m.asked, [])
})

test('more updates than one question holds, or than there ever were, are asked about in several', async () => {
  const all = Array.from({ length: 70 }, (_, i) => staged(`p${i}`, `s${i}`))
  const m = main(...all)
  await m.allowed(...all)
  assert.ok(m.asked.length > 1)
  for (const s of all) await m.u.approve(1, named(s))
  assert.equal(m.minted.length, 70)
})

test('an approval that comes when its window has gone is not handed over', async () => {
  let mint = () => {}
  const u = updates({ staged: async () => vault, approve: () => new Promise((r) => (mint = () => r('approval'))) }, () => 1000)
  await u.see(1, 'v1')
  await u.ask(1, [named(vault)], async () => true)
  const late = u.approve(1, named(vault))
  await new Promise((r) => setImmediate(r))
  u.forget(1)
  mint()
  await assert.rejects(late, refused)
})

test('what main read is let go of after the yes, and an hour after it was read; a no keeps it for the next try', async () => {
  const m = main(vault, gmail)
  for (const s of [vault, gmail]) await m.u.see(1, s.stage)
  assert.equal(await m.ask([vault, gmail], false), false)
  assert.equal(await m.ask([vault, gmail]), true)
  await assert.rejects(m.ask([vault, gmail]), /did not read/)

  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const n = main(vault, gmail)
    await n.u.see(1, 'v1')
    mock.timers.tick(SEEN_MS - 1)
    await n.u.see(1, 'g1')
    mock.timers.tick(SEEN_MS - 1)
    assert.equal(await n.ask([vault, gmail], false), false, 'an hour from the last one')
    mock.timers.tick(1)
    await assert.rejects(n.ask([vault, gmail]), /did not read/)
  } finally {
    mock.timers.reset()
  }
})
