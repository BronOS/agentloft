import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DRAWING } from '@agentloft/sdk/drawing.ts'
import { appLog, appLogFile } from '../src/main/app-log.ts'

const at = new Date('2026-12-29T21:45:00Z')

async function inFolder(run: (file: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'al-log-'))
  try {
    await run(appLogFile(join(dir, 'logs', 'daemon.log')))
  } finally {
    await rm(dir, { recursive: true })
  }
}

test('only the client’s own lines about drawing come into the log, from a window’s own page', () =>
  inFolder(async (file) => {
    const log = appLog(file, () => at)
    log.said(3, DRAWING.lost, true)
    log.said(3, DRAWING.lost, false)
    log.said(3, `${DRAWING.lost} and a secret`, true)
    log.said(3, 'a secret', true)
    log.gone('GPU', 'crashed\nforged line', 5)
    await log.settled()
    assert.equal(
      await readFile(file, 'utf8'),
      `2026-12-29T21:45:00.000Z window 3: ${DRAWING.lost}\n2026-12-29T21:45:00.000Z process gone: GPU, crashedforged line, code 5\n`,
    )
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  }))

test('it is bounded: so many lines a minute, and a full log starts again', () =>
  inFolder(async (file) => {
    const log = appLog(file, () => at)
    for (let i = 0; i < 100; i++) log.said(1, DRAWING.lost, true)
    await log.settled()
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 30)
    await writeFile(file, 'x'.repeat(300 * 1024))
    const next = appLog(file, () => at)
    next.said(1, DRAWING.restored, true)
    await next.settled()
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1)
    assert.equal((await stat(`${file}.1`)).size, 300 * 1024)
  }))
