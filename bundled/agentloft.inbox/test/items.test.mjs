// The check of what a source sends, against the contract's own examples.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeFrom, itemFrom, stateFrom } from '../backend/items.js'
import { contract } from './outside.mjs'

test('the contract’s examples: items and states', () => {
  const all = JSON.parse(contract('examples.json'))
  for (const [kind, from] of [['items', itemFrom], ['states', stateFrom]]) {
    assert.ok(all[kind].length > 5)
    for (const { name, is, as } of all[kind]) assert.deepEqual(from(is), as, `${kind}: ${name}`)
  }
})

test('a source that says nothing sensible of itself goes by its plugin’s id, and can nothing', () => {
  const nothing = { name: 'a.b', scope: '', gives: 'items', can: [] }
  for (const v of [null, 'Gmail', [], { name: 7, can: 'open' }, { name: ' \n ', can: ['delete', '__proto__', 7] }]) assert.deepEqual(describeFrom(v, 'a.b'), nothing)
  const long = describeFrom({ name: 'n'.repeat(999), scope: 'one\ntwo', can: ['signIn', 'open', 'open'], gives: 'events' }, 'a.b')
  assert.deepEqual([long.name.length, long.scope, long.can, long.gives], [200, 'one two', ['open', 'signIn'], 'events'])
})
