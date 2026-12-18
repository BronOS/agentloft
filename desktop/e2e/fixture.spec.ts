// The fixture's own promise: a throwaway folder is gone when its test ends, even when its daemon writes after it.

import { test, expect } from '@playwright/test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { daemon, exited, freePort, sandbox } from './fixture.ts'

test('a sandbox ended before its daemon exits is still removed when the daemon exits', async () => {
  test.setTimeout(30_000)
  const sb = sandbox()
  const d = await daemon(sb, await freePort())
  sb.done()
  // What a daemon still running does as it ends: it writes its last log line and database pages, making the folder again.
  mkdirSync(sb.data, { recursive: true })
  writeFileSync(join(sb.data, 'access.log'), 'late\n')
  d.stdin?.end()
  await exited(d)
  await expect.poll(() => existsSync(sb.dir), { timeout: 5_000 }).toBe(false)
})
