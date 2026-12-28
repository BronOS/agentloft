import { test } from 'node:test'
import assert from 'node:assert/strict'
import { quit, stopWords, whatStops, within } from '../src/main/quit.ts'
import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'

const tab = (title: string, running: boolean): TabInfo =>
  ({ terminal: 1, project: 'p1', title, state: running ? { kind: 'running' } : { kind: 'stopped' } }) as TabInfo

function deps(setting: 'keep' | 'stop', answer: boolean, saved = true) {
  const did: string[] = []
  return {
    did,
    d: {
      setting: () => setting,
      lines: () => ['api: claude'],
      ask: async () => (did.push('ask'), answer),
      save: async () => (did.push('save'), saved),
      stop: async () => void did.push('stop'),
      exit: () => void did.push('exit'),
    },
  }
}

test('within: a call that never answers ends at the deadline; a failure counts as done', async () => {
  await within(new Promise(() => {}), 5)
  await within(Promise.reject(new Error('gone')), 1000)
})

test('keep: quit saves what is typed, exits and stops nothing', async () => {
  const { did, d } = deps('keep', true)
  assert.equal(await quit(d), true)
  assert.deepEqual(did, ['save', 'exit'])
})

test('stop: the dialog first; only yes saves while the daemon is there, stops it, then exits', async () => {
  const yes = deps('stop', true)
  assert.equal(await quit(yes.d), true)
  assert.deepEqual(yes.did, ['ask', 'save', 'stop', 'exit'])
  const no = deps('stop', false)
  assert.equal(await quit(no.d), false)
  assert.deepEqual(no.did, ['ask'], 'Cancel: nothing stops, the app stays')
})

test('a text that would be lost, and the person goes back to it: nothing stops, and the app stays', async () => {
  const keep = deps('keep', true, false)
  assert.equal(await quit(keep.d), false)
  assert.deepEqual(keep.did, ['save'])
  const stop = deps('stop', true, false)
  assert.equal(await quit(stop.d), false)
  assert.deepEqual(stop.did, ['ask', 'save'])
})

test('the list is safe for a system dialog: a title or a name cannot forge lines', () => {
  const lines = whatStops([tab('claude\u{2028}Nothing else stops\u{202e}', true), tab('', true)], () => 'api\nx')
  assert.deepEqual(lines, ['api x: claude Nothing else stops', 'api x: a program'])
})

test('the list names every running program, hidden ones too', () => {
  const lines = whatStops([tab('claude', true), tab('old', false), tab('lazygit', true)], () => 'api')
  assert.deepEqual(lines, ['api: claude', 'api: lazygit'])
  assert.match(stopWords(lines).detail, /api: claude\napi: lazygit/)
  assert.equal(whatStops(Array.from({ length: 20 }, (_, i) => tab(String(i), true)), () => 'p', 12).at(-1), 'and 8 more')
  assert.equal(stopWords(lines).no, 'Cancel')
})
