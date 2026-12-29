// Discover's Check now: the index is fetched again when the person asks, and a fetch that fails keeps the list. And a search there
// for a plugin that is installed says so.

import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { copyPlugin, indexRepo, linkAndApprove, pluginDaemon, signInTrusted } from './goals/plugin-helpers.ts'

let daemon: Daemon
let outside: string
const entry = (id: string, name: string) => ({ id, name, description: 'From the test index.', repo: 'https://example.org/x', tag: 'v1.0.0', version: '1.0.0', sdk: '^1.0' })
test.beforeEach(async () => {
  outside = mkdtempSync('/tmp/al-e2e-repos-')
  daemon = await pluginDaemon({ indexUrl: indexRepo(outside, [entry('dev.test.one', 'One')]) })
})
test.afterEach(async () => {
  await daemon?.stop()
  rmSync(outside, { recursive: true, force: true })
})

test('Check now lists what the index has by now; when it cannot be read, the list stays', async ({ context, page }) => {
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.provider'))
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins/discover`)
  const card = (name: string) => page.getByRole('button', { name: new RegExp(`^${name}`) })
  await expect(card('One')).toBeVisible()
  indexRepo(outside, [entry('dev.test.one', 'One'), entry('dev.test.two', 'Two')])
  const search = page.getByRole('searchbox', { name: 'Search plugins' })
  await search.fill('test index')
  const check = page.getByRole('button', { name: 'Check now' })
  await check.focus()
  await page.keyboard.press('Enter')
  await expect(card('Two')).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: 'The plugin index is checked. 2 plugins are listed.' })).toBeAttached()
  await expect(search).toHaveValue('test index')
  await expect(check).toBeFocused()

  renameSync(join(outside, 'repos'), join(outside, 'gone'))
  await check.click()
  await expect(page.getByRole('alert')).toContainText('could not be read')
  await expect(card('Two')).toBeVisible()
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  renameSync(join(outside, 'gone'), join(outside, 'repos'))
  await check.click()
  await expect(page.getByRole('alert')).toHaveCount(0)

  await search.fill('provider')
  await expect(page.getByText('No plugin matches')).toHaveCount(0)
  await page.locator('.have-note').getByRole('link', { name: 'Test provider' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Test provider' })).toBeVisible()
})
