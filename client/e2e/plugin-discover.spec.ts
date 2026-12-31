// Discover's Check now: the index is fetched again when the person asks, and a fetch that fails keeps the list. And a search there
// for a plugin that is installed says so.

import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { copyPlugin, gitPlugin, indexRepo, linkAndApprove, pluginDaemon, signInTrusted } from './goals/plugin-helpers.ts'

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

function version(v: string) {
  return (dir: string) => {
    const path = join(dir, 'plugin.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), version: v }, null, 2))
  }
}

test('an update that the index lists is said, shows what is new, and is installed', async ({ context, page }) => {
  const repo = gitPlugin(outside, 'test.provider', 'v1.0.0', version('1.0.0'))
  const client = await daemon.trusted()
  const { stage } = await client.call('plugin.stage', { source: { kind: 'git', url: repo, tag: 'v1.0.0' } })
  const { plugin } = await client.call('plugin.approve', { stage })
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  const check = page.getByRole('button', { name: 'Check for updates' })
  await check.click()
  await expect(page.getByText('No updates.')).toBeVisible()

  gitPlugin(outside, 'test.provider', 'v1.1.0', version('1.1.0'))
  indexRepo(outside, [{ ...entry(plugin.id, plugin.name), repo, tag: 'v1.1.0', version: '1.1.0' }])
  await check.click()
  await expect(page.getByText('1 update is ready.')).toBeVisible()
  const ready = page.getByText(`Update ready: ${plugin.name} 1.1.0`)
  await expect(ready).toBeVisible()
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await page.screenshot({ path: test.info().outputPath(`updates-${colorScheme}.png`) })
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  }
  await page.setViewportSize({ width: 420, height: 800 })
  await page.screenshot({ path: test.info().outputPath('updates-narrow.png') })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole('link', { name: 'Discover' }).click()
  await expect(ready).toBeVisible()

  await page.getByRole('button', { name: 'Update…' }).click()
  const dialog = page.getByRole('dialog', { name: `Update ${plugin.name} to 1.1.0?` })
  await dialog.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByText(`${plugin.name} updated to 1.1.0`)).toBeVisible()
  await expect(ready).toHaveCount(0)
  expect((await client.call('plugin.list', {})).plugins.find((p) => p.id === plugin.id)?.version).toBe('1.1.0')
})
