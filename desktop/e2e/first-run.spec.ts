import { expect, test } from '@playwright/test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { launch, sandbox, windowAt } from './fixture.ts'

test('nothing happens without a click', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await expect(page.getByRole('heading', { name: 'Welcome to agentloft' })).toBeVisible()
    // The page is shown only after the launch has decided: nothing answered, nothing of ours installed, no choice
    // remembered. By then nothing may have been installed or started.
    expect(readdirSync(sb.data), 'no daemon ran on this data').toEqual([])
    expect(existsSync(join(sb.home, '.config/systemd/user/agentloft.service'))).toBe(false)
    expect(existsSync(join(sb.home, 'Library/LaunchAgents/dev.agentloft.daemon.plist'))).toBe(false)
    expect(app.windows()).toHaveLength(1)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'How should agentloft start?' })).toBeVisible()
    await expect(page.getByRole('radio', { name: /Start when I log in/ })).toBeChecked()
    expect(readdirSync(sb.data), 'choosing is not starting').toEqual([])
  } finally {
    await app.close()
    sb.done()
  }
})

test('two pages, two bridges: the first-run page gets its two verbs only', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    const seen = await page.evaluate(() => ({
      firstRun: Object.keys((window as { agentloftFirstRun?: object }).agentloftFirstRun ?? {}).toSorted(),
      project: typeof (window as { agentloft?: unknown }).agentloft,
      node: typeof (window as { require?: unknown }).require,
      process: typeof (window as { process?: unknown }).process,
    }))
    expect(seen).toEqual({ firstRun: ['onProgress', 'platform', 'start'], project: 'undefined', node: 'undefined', process: 'undefined' })
    // A bad argument is refused by main before anything runs.
    const bad = await page.evaluate(() =>
      (window as unknown as { agentloftFirstRun: { start(h: unknown): Promise<void> } }).agentloftFirstRun.start('service').then(
        () => 'answered',
        () => 'refused',
      ),
    )
    expect(bad).toBe('refused')
    expect(readdirSync(sb.data)).toEqual([])
  } finally {
    await app.close()
    sb.done()
  }
})
