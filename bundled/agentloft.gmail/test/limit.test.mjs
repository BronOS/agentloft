// The clock, what waits on it, and the pace.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { background, lanes, Latch, Pace, Time } from '../backend/limit.js'
import { Clock, gate } from './world.mjs'

const settle = async () => {
  for (let n = 0; n < 20; n++) await new Promise(setImmediate)
}

test('steady time: a clock set back or ahead by little is no matter, and sleep counts', () => {
  let [wall, run] = [1e12, 1000]
  mock.method(Date, 'now', () => wall)
  mock.method(performance, 'now', () => run)
  try {
    const t = new Time()
    const at = () => Math.round(t.steady())
    wall += 5000, run += 5000
    assert.equal(at(), 5000)
    wall -= 86_400_000, run += 1000
    assert.equal(at(), 6000, 'set back')
    wall += 1000, run += 1000
    assert.equal(at(), 7000)
    // Asleep for an hour: the run clock stood still.
    wall += 3_600_000
    assert.equal(at(), 3_607_000)
  } finally {
    mock.restoreAll()
  }
})

test('a wake is not lost, and many are one', async () => {
  const clock = new Clock()
  const latch = new Latch(clock)
  latch.wake()
  latch.wake()
  await latch.wait()
  let over = false
  void latch.wait(5_000).then(() => (over = true))
  await settle()
  assert.equal(over, false)
  clock.next(5_000)
  await settle()
  assert.deepEqual([over, clock.timers.size], [true, 0])
})

test('the pace: no minute above the ceiling, room for a mark, and a hold that only grows', async () => {
  const clock = new Clock()
  const pace = new Pace(clock)
  assert.deepEqual([pace.take(60, 100), pace.take(41, 100), pace.take(41, 120)], [0, 60_000, 0])
  clock.run = 59_999
  assert.equal(pace.take(60, 120), 1)
  clock.run = 60_000
  assert.equal(pace.take(60, 120), 0)
  pace.hold(5_000)
  pace.hold(1_000)
  assert.equal(pace.held(), 5_000)

  const stop = new AbortController()
  const waiting = pace.room(100, 120, stop.signal)
  stop.abort(new Error('given up'))
  await assert.rejects(waiting, /given up/)
  assert.equal(clock.timers.size, 0)
})

test('the pace goes on from what an earlier run used, until that minute is over', () => {
  const clock = new Clock()
  const pace = new Pace(clock)
  pace.before(4_800, 45_000)
  assert.deepEqual([pace.used(), pace.take(1, 4_800), pace.take(100, 5_900)], [4_800, 45_000, 0])
  clock.run = 45_000
  assert.deepEqual([pace.used(), pace.take(4_700, 4_800)], [100, 0])
})

test('lanes: so many at once, in order, and a failure frees its lane', async () => {
  const lane = lanes(2)
  const gates = [gate(), gate(), gate()]
  const did = []
  const work = gates.map((g, n) => lane(async () => (did.push(n), await g, n === 0 && Promise.reject(new Error('x')))))
  await settle()
  assert.deepEqual(did, [0, 1])
  gates[0].open()
  await assert.rejects(work[0], /x/)
  await settle()
  assert.deepEqual(did, [0, 1, 2])
  gates[1].open(), gates[2].open()
  await Promise.all(work.slice(1))
})

test('background: what fails or lasts holds up nothing after it', async () => {
  const run = background()
  const never = run(() => gate())
  await assert.rejects(run(() => { throw new Error('x') }), /x/)
  assert.equal(await run(async () => 7), 7)
  void never
})
