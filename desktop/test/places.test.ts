// Where each project's window was: what is kept, for whom, and what a damaged file does.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { follow, noted, placeFor, placeNow, places, type Place } from '../src/main/places.ts'

const B = { x: 10, y: 20, width: 900, height: 700 }
const FULL = { x: 0, y: 0, width: 2560, height: 1440 }
const at = (project: string, over: Partial<Place> = {}): Place => ({ project, bounds: B, ...over })

test('a window that fills the screen is kept with the bounds it goes back to', () => {
  const w = (o: { full?: boolean; max?: boolean; normal?: typeof B }) => ({ getBounds: () => FULL, getNormalBounds: () => o.normal ?? B, isFullScreen: () => o.full === true, isMaximized: () => o.max === true })
  assert.deepEqual(placeNow(w({})), { bounds: B })
  assert.deepEqual(placeNow(w({ full: true })), { bounds: B, filled: 'screen' })
  assert.deepEqual(placeNow(w({ max: true })), { bounds: B, filled: 'max' })
  assert.deepEqual(placeNow(w({ full: true, max: true })), { bounds: B, filled: 'screen' })
  assert.deepEqual(placeNow(w({}), 'screen'), { bounds: B, filled: 'screen' }, 'on its way there')
  assert.deepEqual(placeNow(w({ normal: { x: 0, y: 0, width: 0, height: 0 } })), { bounds: FULL }, 'a system that does not say')
})

test('what the system does to a window that closes, or while the app ends, is not remembered', () => {
  const w = new EventEmitter()
  const did: string[] = []
  const heard = () => did.splice(0)
  let ending = false
  const f = follow(w, { ending: () => ending, hidden: () => false, note: () => did.push('note'), save: () => did.push('save'), tell: () => did.push('tell') })
  w.emit('resized')
  assert.deepEqual(heard(), ['note', 'save', 'tell'])

  f.asked()
  f.closes(true)
  assert.deepEqual(heard(), ['note', 'save'], 'its last place')
  w.emit('leave-full-screen')
  assert.deepEqual(heard(), ['tell'], 'neither its place nor the list')
  f.closes(false)
  w.emit('moved')
  assert.deepEqual(heard(), ['note', 'save', 'tell'], 'its page kept it')

  // Quit: the list is written, and the windows close one after another.
  ending = true
  f.asked()
  w.emit('leave-full-screen')
  f.closed()
  assert.deepEqual(heard(), ['tell'])
  ending = false
  f.closed()
  assert.deepEqual(heard(), ['save', 'tell'], 'a window closed by itself is forgotten')
})

test('each project of each daemon has one place, the last one', () => {
  const far = 'https://example.com'
  let list = noted([], at('p1'))
  list = noted(list, at('p1', { daemon: far, filled: 'max' }))
  list = noted(list, at('p2'))
  list = noted(list, at('p1', { filled: 'screen' }))
  assert.deepEqual(list.map((p) => [p.project, p.daemon]), [['p1', undefined], ['p2', undefined], ['p1', far]])
  assert.equal(placeFor(list, undefined, 'p1')?.filled, 'screen')
  assert.equal(placeFor(list, far, 'p1')?.filled, 'max')
  assert.equal(placeFor(list, far, 'p2'), undefined, 'not on record: the default')
  assert.equal(placeFor(list, undefined, null)?.project, 'p1', 'the page picks the project: the last window’s place')
  for (let i = 0; i < 300; i++) list = noted(list, at(`q${i}`))
  assert.equal(list.length, 200)
  assert.equal(list[0]!.project, 'q299')
})

test('places outlive the app; a forgotten daemon’s go, and a damaged file is no places', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'al-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'places.json')
  const a = await places(dir)
  assert.deepEqual(a.all(), [])
  a.note(at('p1', { filled: 'screen' }))
  a.note(at('p2', { daemon: 'https://example.com' }))
  await a.flush()
  const b = await places(dir)
  assert.deepEqual(b.all(), [at('p2', { daemon: 'https://example.com' }), at('p1', { filled: 'screen' })])
  b.forget('https://example.com')
  await b.flush()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [at('p1', { filled: 'screen' })])

  // The longest names there are, and as many as are kept: all read back.
  const long = `https://${'a'.repeat(280)}.example`
  for (let i = 0; i < 250; i++) b.note(at(`${'p'.repeat(60)}${i}`, { daemon: long }))
  await b.flush()
  assert.equal((await places(dir)).all().length, 200)

  writeFileSync(file, JSON.stringify([at('p1'), { project: 'p2' }, { project: null, bounds: B }, { project: 'p3', bounds: { ...B, width: -1 } }, 7, at('../x'), at('p4', { filled: 'half' as never })]))
  assert.deepEqual((await places(dir)).all(), [at('p1'), at('p4')])
  for (const bad of ['', '{"a":1}', '[{"project"', 'x'.repeat(200_000)]) {
    writeFileSync(file, bad)
    assert.deepEqual((await places(dir)).all(), [], bad.slice(0, 20))
  }
})
