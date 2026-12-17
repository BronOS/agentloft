import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onLaunch, plan, remember, remembered, throwaway, withLog } from '../src/main/first-run.ts'

test('with nothing installed and nothing chosen, a launch only asks', () => {
  assert.equal(onLaunch(null, null), 'ask')
  assert.equal(onLaunch({ file: 'none', running: false }, null), 'ask')
  assert.equal(onLaunch({ file: 'foreign', running: false }, null), 'ask', 'someone else’s unit is not a choice')
  assert.equal(onLaunch({ file: 'ours', running: false }, null), 'service')
  assert.equal(onLaunch({ file: 'none', running: false }, 'app'), 'spawn')
  assert.equal(onLaunch({ file: 'none', running: false }, 'login'), 'ask', 'the login item was removed since')
})

test('a throwaway data folder asks at every launch and never gets a login item', () => {
  assert.equal(throwaway({ AGENTLOFT_DATA_DIR: '/tmp/x' }), true)
  assert.equal(throwaway({ AGENTLOFT_DATA_DIR: '' }), false)
  assert.equal(throwaway({}), false)
  assert.equal(onLaunch({ file: 'ours', running: true }, null, true), 'ask', 'the real login service is not this folder’s')
  assert.equal(onLaunch(null, 'app', true), 'ask', 'a choice remembered elsewhere is not this folder’s')
  assert.deepEqual(plan('login', true), { start: 'spawn', remember: false, skipLogin: true })
  assert.deepEqual(plan('app', true), { start: 'spawn', remember: false, skipLogin: true })
  assert.deepEqual(plan('login', false), { start: 'service', remember: false, skipLogin: false })
  assert.deepEqual(plan('app', false), { start: 'spawn', remember: true, skipLogin: false })
})

test('the choice is remembered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    assert.equal(await remembered(dir), null)
    await remember(dir, 'app')
    assert.equal(await remembered(dir), 'app')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('"Show the log" reads only the end of a log that is never rotated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    // A sparse 4 GB log (no disk used) whose last lines are real: read whole, it would not even fit in a string.
    const log = join(dir, 'daemon.log')
    const f = await open(log, 'w')
    const tail = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n'
    await f.write(tail, 4 * 1024 ** 3)
    await f.close()
    const text = await withLog('agentloft did not answer', log, false, false)
    assert.match(text, /line 29$/)
    assert.match(text, /line 11\n/)
    assert.doesNotMatch(text, /line 10\n/, 'the last lines only (the final newline counts as one)')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
