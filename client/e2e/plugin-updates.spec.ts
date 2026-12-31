// Settings › Plugins, updates: the check moves nothing in the page's head.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { gitPlugin, indexRepo, pluginDaemon, signInTrusted } from './goals/plugin-helpers.ts'

let daemon: Daemon
let outside: string
test.beforeEach(async () => {
  outside = mkdtempSync('/tmp/al-e2e-repos-')
  daemon = await pluginDaemon({ indexUrl: indexRepo(outside, []) })
})
test.afterEach(async () => {
  await daemon?.stop()
  rmSync(outside, { recursive: true, force: true })
})

type Manifest = { id: string; name: string; version: string; capabilities: { net?: string[] } }

/** One of the test plugins at a version, tagged in its repository; `more` changes its manifest. */
function release(name: string, version: string, more: (m: Manifest) => void = () => {}): string {
  return gitPlugin(outside, name, `v${version}`, (dir) => {
    const path = join(dir, 'plugin.json')
    const m = { ...(JSON.parse(readFileSync(path, 'utf8')) as Manifest), version }
    more(m)
    writeFileSync(path, JSON.stringify(m, null, 2))
  })
}

async function install(name: string): Promise<{ id: string; name: string; repo: string }> {
  const repo = release(name, '1.0.0')
  const client = await daemon.trusted()
  const { stage } = await client.call('plugin.stage', { source: { kind: 'git', url: repo, tag: 'v1.0.0' } })
  const { plugin } = await client.call('plugin.approve', { stage })
  return { id: plugin.id, name: plugin.name, repo }
}

/** The index lists version 1.1.0 of each. */
const list = (plugins: readonly { id: string; name: string; repo: string }[]) =>
  indexRepo(outside, plugins.map((p) => ({ ...p, description: 'From the test index.', tag: 'v1.1.0', version: '1.1.0', sdk: '^1.0' })))

/** Notes the places of all that the head holds, but the check's words, at every frame until it is asked for them. */
async function watchHead(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen = new Set<string>()
    const look = () => {
      const parts = [...document.querySelectorAll('.phead, .phead h1, .phead .sub, .phead button, .phead output, .plug-tabs')]
      seen.add(parts.map((e) => { const r = e.getBoundingClientRect(); return `${e.tagName} ${r.x},${r.y} ${r.width}x${r.height}` }).join(' | '))
      frame = requestAnimationFrame(look)
    }
    let frame = requestAnimationFrame(look)
    Object.assign(window, { headSeen: () => { cancelAnimationFrame(frame); look(); cancelAnimationFrame(frame); return [...seen] } })
  })
  return () => page.evaluate(() => (window as unknown as { headSeen: () => string[] }).headSeen())
}

test('Check for updates moves nothing in the head, whatever its words say', async ({ context, page }) => {
  const { project } = await daemon.seed(0)
  const plugins = [await install('test.provider'), await install('test.sender')]
  await signInTrusted(context, page, daemon)
  for (const width of [1280, 1000, 780, 420, 360]) {
    await page.setViewportSize({ width, height: 800 })
    // From a project the line under the title is the longest.
    await page.goto(`${daemon.url}/p/${project}`)
    await expect(page.getByRole('banner')).toBeVisible()
    await page.goto(`${daemon.url}/settings/plugins`)
    const check = page.getByRole('button', { name: 'Check for updates' })
    await expect(check).toBeVisible()
    const words = page.locator('.phead output')
    await expect(words).toHaveText('')
    const seen = await watchHead(page)
    await check.click()
    await expect(words).toHaveText('No updates.')
    await page.screenshot({ path: test.info().outputPath(`head-${width}.png`) })
    list(plugins)
    await check.click()
    await expect(words).toHaveText('2 updates are ready.')
    const places = await seen()
    expect(places, `at ${width}`).toHaveLength(1)
    // The two buttons are on one line, and the words fit in theirs.
    const [a, b] = await page.locator('.phead button').evaluateAll((all) => all.slice(0, 2).map((e) => e.getBoundingClientRect().y))
    expect(a).toBe(b)
    expect(await words.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
    list([])
  }
})
