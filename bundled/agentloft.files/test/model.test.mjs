// The tree as rows: order, places, names and what of it is drawn. From the plugin's folder: node --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fresh, ordered, packed, pieces } from '../backend/rows.js'
import { cleaned, EDIT, found, inSight, instead, kept, marked, parts, takes, Tree, typed, uploaded } from '../view/model.js'

const quick = { timeout: 5000 }
const file = (name) => [name, 0, 0]
const dir = (name) => [name, 1, 0]
const keys = (rows) => rows.map((r) => r.key)

function sample() {
  const t = new Tree()
  t.put('', [dir('docs'), dir('src'), file('a.md')], 3)
  t.put('src', [file('main.ts')], 1)
  t.open.add('src')
  return t
}

test('folders come first, then names as a person reads them; git’s folder and a save’s own file stay out', quick, () => {
  const names = ['b10', 'b2', '.git', '.al-0123456789abcdef.tmp', 'A', '.github'].map((name) => ({ name, kind: 'file' }))
  const all = ordered([...names, { name: 'z', kind: 'dir' }, { name: '.git', kind: 'dir' }])
  assert.deepEqual(all.map((e) => e.name), ['z', '.github', 'A', 'b2', 'b10'])
  assert.deepEqual(packed([{ name: 'x', kind: 'dir', ignored: true }]), [['x', 1, 1]])
})

test('what is dropped goes into the folder of the row under it, and beside the rows into the project’s own', quick, () => {
  const t = sample()
  t.edit = { kind: 'new', dir: 'src', folder: false }
  assert.deepEqual(t.rows().map((r) => [r.type, takes(r)]), [['folder', 'docs'], ['folder', 'src'], ['edit', 'src'], ['file', 'src'], ['file', '']])
  t.put('src', [file('main.ts')], 3)
  assert.equal(takes(t.rows().find((r) => r.type === 'more')), 'src')
  assert.equal(takes(undefined), '')
  assert.deepEqual(found([['docs/a.md', 0]], true).map(takes), ['docs', ''])
})

test('new names are told, but not when a whole branch came', quick, () => {
  const e = (n) => ({ name: n, kind: 'file' })
  assert.deepEqual(fresh(new Map([['a', 'file']]), [e('a'), e('b')]), ['b'])
  assert.deepEqual(fresh(new Map(), Array.from({ length: 51 }, (_, i) => e(`${i}`))), [])
})

test('a big folder goes in pieces a message can carry, and an empty one in one', quick, () => {
  const rows = Array.from({ length: 20_000 }, (_, i) => file(`${'é'.repeat(200)}${i}`))
  const all = pieces(rows)
  for (const p of all) assert.ok(Buffer.byteLength(JSON.stringify(p)) < 1_000_000)
  assert.deepEqual(all.flat(), rows)
  assert.deepEqual(pieces([]), [[]])
})

test('rows carry their level and their place among their own', quick, () => {
  const rows = sample().rows()
  assert.deepEqual(rows.map((r) => [r.key, r.level, r.pos, r.set, r.open]), [
    ['docs', 0, 1, 3, false],
    ['src', 0, 2, 3, true],
    ['src/main.ts', 1, 1, 1, undefined],
    ['a.md', 0, 3, 3, undefined],
  ])
})

test('only open folders in sight are followed, and one that went is followed again when it is back', quick, () => {
  const t = sample()
  t.open.add('docs/deep')
  assert.deepEqual(t.dirs().map(([d]) => d), ['', 'src'], 'docs is closed')
  t.put('', [dir('docs')], 1)
  assert.deepEqual(t.dirs().map(([d]) => d), [''])
  t.put('', [dir('src')], 1)
  assert.deepEqual(t.dirs().map(([d]) => d), ['', 'src'])
})

test('a new name is typed after the folders, a changed one in its row', quick, () => {
  const t = sample()
  t.edit = { kind: 'new', dir: '', folder: false }
  assert.deepEqual(keys(t.rows()), ['docs', 'src', 'src/main.ts', EDIT, 'a.md'])
  t.edit = { kind: 'rename', path: 'src/main.ts', folder: false }
  assert.deepEqual(keys(t.rows()), ['docs', 'src', EDIT, 'a.md'])
  t.put('src', [], 0)
  t.edit = { kind: 'new', dir: 'src', folder: true }
  assert.deepEqual(keys(t.rows()), ['docs', 'src', EDIT, 'a.md'], 'in an empty folder')
  assert.equal(t.lost(), false)
  t.edit = { kind: 'new', dir: 'docs', folder: true }
  assert.equal(t.lost(), false, 'a folder not read yet')
  t.put('', [dir('src')], 1)
  assert.equal(t.lost(), true)
})

test('a renamed folder stays open, with what is open in it', quick, () => {
  const t = sample()
  t.renamed('src', 'lib')
  assert.deepEqual([...t.open], ['lib'])
  assert.ok(t.lists.has('lib'))
})

test('a folder shows a part, and says how many are left', quick, () => {
  const t = new Tree()
  t.put('', [file('a')], 5)
  const last = t.rows().at(-1)
  assert.deepEqual([last.type, last.left, last.set], ['more', 4, 2])
})

test('what was at the top stays there when rows come above it', quick, () => {
  const rows = (names) => names.map((key) => ({ key }))
  const before = rows(['a', 'b', 'c', 'd'])
  assert.equal(kept(before, rows(['a', 'a2', 'b', 'c', 'd']), 57, 26), 83)
  assert.equal(kept(before, rows(['a', 'b', 'd']), 57, 26), 31, 'its own row went: the next one')
  assert.equal(kept(before, rows(['new', 'a']), 0, 26), 0, 'at the top one stays at the top')
})

test('the keys go to the closed folder, or to what took the place', quick, () => {
  const t = sample()
  const before = t.rows()
  t.toggle('src')
  assert.equal(instead(before, t.rows(), 'src/main.ts'), 'src')
  assert.equal(instead(before, before.slice(0, 3), 'a.md'), 'src/main.ts')
  assert.equal(instead(before, [], 'a.md'), null)
})

test('typed letters find the next row that starts so, and go round', quick, () => {
  const rows = ['apple', 'pear', 'plum'].map((name) => ({ name }))
  assert.equal(typed(rows, 1, 'p').name, 'plum')
  assert.equal(typed(rows, 2, 'P').name, 'pear')
  assert.equal(typed(rows, 1, 'pe').name, 'pear')
  assert.equal(typed(rows, 1, 'x'), null)
})

test('only the rows in sight are drawn, of twenty thousand', quick, () => {
  const [from, to] = inSight(260_000, 800, 26, 20_000)
  assert.ok(from <= 10_000 && to >= 10_031 && to - from < 60)
  assert.deepEqual(inSight(0, 800, 26, 3), [0, 3])
})

test('names: the ending apart, the filter’s mark, what may be typed', quick, () => {
  assert.deepEqual(parts('a.test.ts'), ['a.test', '.ts'])
  assert.deepEqual(parts('.env'), ['.env', ''])
  assert.deepEqual(marked('README', 'docs read'), [0, 4])
  assert.equal(marked('İx', 'x'), null)
  assert.equal(cleaned('  /a/b/ '), 'a/b')
  assert.equal(cleaned(' / '), null)
  assert.equal(found([['a/b.ts', 0]], true).at(-1).type, 'note')
})

test('a name has no place only once a folder that was read does not have it', quick, () => {
  const t = sample()
  t.reach('docs/deep')
  for (const edit of [{ kind: 'rename', path: 'docs/deep/c.ts' }, { kind: 'new', dir: 'docs/x' }]) {
    t.edit = edit
    assert.equal(t.lost(), false, 'not read yet')
  }
  t.edit = { kind: 'rename', path: 'src/gone.ts' }
  assert.equal(t.lost(), true)
  t.put('src', [file('main.ts')], 5000)
  assert.equal(t.lost(), false, 'it may be among the rest')
  assert.equal(t.short(), 'src')
  t.edit = { kind: 'new', dir: 'docs' }
  t.fail('docs', '')
  assert.equal(t.lost(), true)
  t.edit = null
  assert.equal(t.short(), null)
})

test('what a folder had goes with it, and it stays open for when it is back', quick, () => {
  const t = sample()
  t.put('', [dir('docs'), file('a.md')], 2)
  assert.equal(t.lists.has('src'), false)
  assert.equal(t.open.has('src'), true)
  t.put('', [dir('docs'), dir('src'), file('a.md')], 3)
  assert.deepEqual(keys(t.rows()), ['docs', 'src', 'a.md'], 'nothing old is shown')
  t.fail('src', '')
  assert.deepEqual(t.failed(''), ['src'])
  assert.deepEqual(keys(t.rows()), ['docs', 'src', 'a.md'])
  t.put('src', [file('new.ts')], 1)
  assert.deepEqual(t.failed(''), [])
  t.fail('', 'The project is not there')
  assert.deepEqual(t.rows().map((r) => r.text), ['The project is not there'])
  // Whichever of them is told first: each is asked for once the one above it is back.
  t.reach('src/deep')
  t.fail('', 'The project is not there')
  t.put('', [dir('src')], 1)
  assert.deepEqual(t.failed(''), ['src'])
  t.put('src', [dir('deep')], 1)
  assert.deepEqual(t.failed('src'), ['src/deep'])
})

test('an upload is shown as its file, or as the folder it came in, by the names they got there', quick, () => {
  assert.equal(uploaded(['docs/a (2).md', 'docs/b.md'], 'docs'), 'docs/a (2).md')
  assert.equal(uploaded([null, 'docs/site (2)/x/y.md'], 'docs'), 'docs/site (2)')
  assert.equal(uploaded(['site/x.md'], ''), 'site')
  assert.equal(uploaded(['x.md'], ''), 'x.md')
  assert.equal(uploaded([null, null], ''), null)
})
