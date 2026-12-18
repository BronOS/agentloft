// Daemon exit closes every terminal: after stdin closes, SIGTERM or SIGINT, nothing a terminal started is left
// running, a background job included, and the daemon is gone within its bounded wait.

import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Launch } from '../../src/protocol.gen.ts'
import { buildDaemon, connect, sleep, startDaemon, until, type Daemon } from './daemon.ts'

before(buildDaemon, { timeout: 600_000 })

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function run(how: 'stdin' | 'SIGTERM' | 'SIGINT' | 'close'): Promise<void> {
  const d = await startDaemon()
  // Whatever fails below, the daemon goes with the test: one left running would keep this file from ever ending.
  try {
    await exit(d, how)
  } finally {
    if (d.proc.exitCode === null && d.proc.signalCode === null) d.proc.kill('SIGKILL')
  }
}

async function exit(d: Daemon, how: 'stdin' | 'SIGTERM' | 'SIGINT' | 'close'): Promise<void> {
  const pids = join(d.dir, `pids-${how}`)
  const owner = await connect(d.url, d.tokens.owner)
  // Two terminals, each with a background job and a foreground one; every pid written down.
  for (let i = 0; i < 2; i++) {
    // The jobs ignore SIGHUP, so the pty's hangup alone cannot end them: only the daemon closing its terminals can.
    const script = `trap '' HUP; sleep 300 & echo $! >> ${pids}; echo $$ >> ${pids}; sleep 301 & echo $! >> ${pids}; wait`
    const launch: Launch = { kind: 'command', argv: ['/bin/sh', '-c', script] }
    await owner.call('terminal.open', { project: d.projects.p1, launch, cols: 80, rows: 24 })
  }
  await until('pids written', () => {
    try {
      return readFileSync(pids, 'utf8').trim().split('\n').length === 6
    } catch {
      return false
    }
  })
  const list = readFileSync(pids, 'utf8').trim().split('\n').map(Number)
  assert.ok(list.every(alive), 'all running before')
  const t0 = Date.now()
  if (how === 'close') {
    await owner.call('terminal.close', { terminal: 1 })
    await owner.call('terminal.close', { terminal: 2 })
  } else if (how === 'stdin') d.stop()
  else d.proc.kill(how)
  if (how !== 'close') {
    const code = await Promise.race([d.exited, sleep(5000).then(() => 'still running')])
    assert.notEqual(code, 'still running', `the daemon exits after ${how}`)
    assert.ok(Date.now() - t0 < 4000, `within the 2 s wait plus slack: ${Date.now() - t0} ms`)
  }
  // A close sends SIGHUP, then SIGKILL after a grace period; allow it and the reap.
  await until('the jobs end', () => !list.some(alive), 3000).catch(() => {})
  const left = list.filter(alive)
  for (const pid of left) process.kill(pid, 'SIGKILL')
  owner.close()
  if (how === 'close') {
    d.stop()
    await d.exited
  }
  assert.deepEqual(left, [], `processes left after ${how}`)
}

describe('daemon exit leaves no process behind', { timeout: 60_000 }, () => {
  for (const how of ['close', 'stdin', 'SIGTERM', 'SIGINT'] as const) {
    it(`after ${how}`, () => run(how))
  }
})
