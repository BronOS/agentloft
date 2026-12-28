// The open folders, against a disk of the test's own. From the plugin's folder: node --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Folders, MOST_WATCHED } from '../backend/folders.js'

const quick = { timeout: 5000 }
const wait = (ms) => new Promise((go) => setTimeout(go, ms))
const file = (name) => ({ name, kind: 'file' })

function disk(folders) {
  const said = { lists: [], changed: [], gone: [], warned: 0, watches: new Map(), most: 0 }
  let now = 0
  const all = new Folders({
    async list(dir, after) {
      said.lists.push(dir)
      said.most = Math.max(said.most, ++now)
      await wait(1)
      now--
      if (!folders[dir]) throw new Error('no such folder')
      const at = after === undefined ? 0 : Number(after)
      const entries = folders[dir].slice(at, at + 2)
      return at + 2 < folders[dir].length ? { entries, next: `${at + 2}` } : { entries }
    },
    async watch(dir, handler) {
      said.watches.set(dir, handler)
      queueMicrotask(() => handler({ kind: 'snapshot', entries: folders[dir] }))
      return { dispose: () => said.watches.delete(dir) }
    },
    changed: (dir, names) => said.changed.push([dir, names]),
    gone: (dir) => said.gone.push(dir),
    warn: () => said.warned++,
  })
  return { all, said }
}

test('a folder is read whole, once, and followed', quick, async () => {
  const { all, said } = disk({ '': ['a', 'b', 'c'].map(file) })
  assert.equal((await all.open('')).length, 3)
  await wait(20)
  assert.equal(said.lists.length, 2, 'two pages')
  await all.open('')
  assert.equal(said.lists.length, 2, 'known while it is watched')
  assert.deepEqual(said.changed, [], 'the watch’s first look is what was read')
})

test('changes that come together are one reading; another text in a file is none', quick, async () => {
  const folders = { '': [file('a')] }
  const { all, said } = disk(folders)
  await all.open('')
  await wait(10)
  const change = (name, entry) => said.watches.get('')({ kind: 'change', name, entry })
  change('a', file('a'))
  change('.git', { name: '.git', kind: 'dir' })
  await wait(100)
  assert.deepEqual(said.changed, [])
  for (const n of ['b', 'c']) {
    folders[''].push(file(n))
    change(n, file(n))
  }
  await wait(120)
  assert.deepEqual(said.changed, [['', ['b', 'c']]])
})

test('new rules of what git ignores read every open folder again', quick, async () => {
  const { all, said } = disk({ '': [file('.gitignore')], src: [file('x')] })
  await Promise.all([all.open(''), all.open('src')])
  await wait(10)
  said.watches.get('')({ kind: 'change', name: '.gitignore', entry: file('.gitignore') })
  await wait(120)
  assert.deepEqual(said.changed.map(([d]) => d).sort(), ['', 'src'])
})

test('a folder that goes is told and let go; one no page has open is let go', quick, async () => {
  const { all, said } = disk({ '': [], src: [], docs: [] })
  await Promise.all(['', 'src', 'docs'].map((d) => all.open(d)))
  await wait(10)
  said.watches.get('src')({ kind: 'gone' })
  assert.deepEqual(said.gone, ['src'])
  all.keep(new Set(['']))
  assert.deepEqual([...said.watches.keys()], [''])
  assert.equal(all.entries('docs'), null)
  await assert.rejects(all.open('nowhere'))
})

test('no more is watched, nor asked for at once, than the host takes', quick, async () => {
  const names = Array.from({ length: 200 }, (_, i) => `d${i}`)
  const { all, said } = disk(Object.fromEntries(names.map((n) => [n, []])))
  await Promise.all(names.map((n) => all.open(n)))
  await wait(50)
  assert.equal(said.watches.size, MOST_WATCHED)
  assert.ok(said.most <= 6, `${said.most} at once`)
  const before = said.lists.length
  await all.open('d199')
  assert.equal(said.lists.length, before + 1, 'one not watched is read again')
})
