// When what is in doubt is read again: soon, then ever less often, each thread by itself.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Doubts, LIST, MOST_MS } from '../backend/doubt.js'
import { Clock } from './world.mjs'

const rig = () => {
  const clock = new Clock()
  return { clock, doubts: new Doubts(clock) }
}

test('the waits of one that keeps failing grow up to the longest, and start again once it is settled', () => {
  const { clock, doubts } = rig()
  const waits = []
  for (let n = 0; n < 12; n++) {
    doubts.failed('a', '7')
    waits.push(doubts.next() - clock.run)
    clock.run = doubts.next()
  }
  assert.deepEqual(waits.slice(0, 4), [10_000, 20_000, 40_000, 80_000])
  assert.equal(waits.at(-1), MOST_MS)
  doubts.failed('a', '7')
  doubts.failed('b', '1')
  assert.equal(doubts.next() - clock.run, 10_000, 'another one has its own')
  doubts.settle('a')
  doubts.settle('b')
  assert.deepEqual([doubts.next(), doubts.tries('a')], [Infinity, 0])
})

test('wanted when due, or when the list knows of something later; one that was marked at any look', () => {
  const { clock, doubts } = rig()
  doubts.failed('a', '7')
  assert.deepEqual([doubts.wants('a', '7'), doubts.wants('a', '9')], [false, true])
  clock.run = 10_000
  assert.equal(doubts.wants('a', '7'), true)
  doubts.raise('b')
  assert.deepEqual([doubts.wants('b', '7'), doubts.wants('b', '')], [true, true])
  // A mark brings one that failed nearer, never further off.
  for (let n = 0; n < 5; n++) doubts.failed('a', '7')
  doubts.raise('a')
  assert.deepEqual([doubts.next(), doubts.tries('a')], [20_000, 6])
})

test('after a look nothing is due at once, and what left the list is not looked for', () => {
  const { clock, doubts } = rig()
  doubts.raise('a')
  doubts.raise(LIST)
  clock.run = 60_000
  doubts.putOff()
  assert.equal(doubts.next(), 70_000)
  doubts.only(new Map([['b', '1']]))
  assert.deepEqual([doubts.has('a'), doubts.has(LIST)], [false, true])
})
