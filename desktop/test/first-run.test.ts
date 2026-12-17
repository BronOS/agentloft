import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onLaunch, remember, remembered } from '../src/main/first-run.ts'

test('with nothing installed and nothing chosen, a launch only asks', () => {
  assert.equal(onLaunch(null, null), 'ask')
  assert.equal(onLaunch({ file: 'none', running: false }, null), 'ask')
  assert.equal(onLaunch({ file: 'foreign', running: false }, null), 'ask', 'someone else’s unit is not a choice')
  assert.equal(onLaunch({ file: 'ours', running: false }, null), 'service')
  assert.equal(onLaunch({ file: 'none', running: false }, 'app'), 'spawn')
  assert.equal(onLaunch({ file: 'none', running: false }, 'login'), 'ask', 'the login item was removed since')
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
