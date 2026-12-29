// Plugins' pictures (ADR 0074) as a person sees them: the cards in Settings › Plugins › Installed, wide and on a phone,
// and the card and the screenshot on a plugin's page, whose words do not move when the pictures come.

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page, type Route } from '@playwright/test'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { freshProject } from './goals/layout-helpers.ts'
import { copyPlugin, indexRepo, linkAndApprove } from './goals/plugin-helpers.ts'
import { recordViolations, signIn } from './pages.ts'

let daemon: Daemon
let project: ProjectId
let root: string
let outside: string
let linked: string
test.beforeAll(async () => {
  root = mkdtempSync('/tmp/al-e2e-pictures-')
  for (const name of ['agentloft.editor', 'agentloft.reply']) cpSync(join(BUNDLED_ROOTS[0]!, name), join(root, name), { recursive: true })
  outside = mkdtempSync('/tmp/al-e2e-repos-')
  const entry = { repo: 'https://code.example/x.git', tag: 'v1.0.0', version: '1.0.0', sdk: '^1.0' }
  const indexUrl = indexRepo(outside, [
    { ...entry, id: 'dev.harbor.tide', name: 'Tide', description: 'The next high water.' },
    { ...entry, id: 'dev.harbor.notes', name: 'Field notes', icon: 'pen', description: 'Small notes beside a project, kept in its folder, with a line for each day and who wrote it.' },
  ])
  daemon = await startDaemon({ plugins: { bundledRoots: [root], indexUrl } })
  project = (await freshProject(daemon, await daemon.trusted(), 'harbor', 1)).project
  linked = copyPlugin(daemon, 'test.sender')
  // A card that is none: as if there were no card.
  writeFileSync(join(linked, 'card.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  await linkAndApprove(daemon, linked, [project])
})
test.afterAll(async () => {
  await daemon?.stop()
  for (const dir of [root, outside]) if (dir) rmSync(dir, { recursive: true, force: true })
})

const row = (page: Page, name: string) => page.locator('.pl-row').filter({ hasText: name })
const card = (at: Locator) => at.locator('.card-pic')
/** The pixels of the picture shown, 0 while there is none. */
const drawn = (at: Locator) => at.locator('img').evaluate((e: HTMLImageElement) => (e.complete ? [e.naturalWidth, e.naturalHeight] : []))

test('Installed shows each plugin’s card: its own, of one that waits too, and one made from the icon', async ({ page }) => {
  const seen = await recordViolations(page)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  for (const name of ['Editor', 'Latest reply']) {
    await expect.poll(() => drawn(card(row(page, name)))).toEqual([1280, 800])
    await expect(card(row(page, name)).locator('img')).toHaveAttribute('alt', '')
    const box = (await card(row(page, name)).boundingBox())!
    expect([box.width, box.height]).toEqual([96, 60])
  }
  await expect(card(row(page, 'Test sender')).locator('svg')).toBeVisible()
  await expect(card(row(page, 'Test sender')).locator('img')).toHaveCount(0)
  // The nav keeps its small icons.
  await expect(page.getByRole('complementary', { name: 'Settings' }).locator('.card-pic')).toHaveCount(0)
  expect(seen).toEqual([])
})

test('on a phone, the rows keep to the window, and the switch is under the words', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  await expect.poll(() => drawn(card(row(page, 'Editor')))).toEqual([1280, 800])
  const words = (await row(page, 'Editor').locator('.t').boundingBox())!
  const here = (await row(page, 'Editor').locator('.here').boundingBox())!
  expect(here.y).toBeGreaterThanOrEqual(words.y + words.height)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  for (const at of await page.locator('.pl-row > *').all()) {
    const box = (await at.boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(390)
  }
})

test('a plugin’s page has its card and its screenshot, and nothing moves when they come; a changed one shows after a reload', async ({ page }) => {
  await signIn(page, daemon)
  // The pictures wait until the page was measured without them.
  const held: Route[] = []
  let hold = true
  await page.route('**/d/*', (route) => (hold ? void held.push(route) : route.continue()))
  await page.goto(`${daemon.url}/settings/plugin/agentloft.editor`)
  const shot = page.locator('.shot')
  const next = page.locator('.shot ~ *').first()
  await expect(shot).toBeVisible()
  const before = [await shot.boundingBox(), await next.boundingBox()]
  await expect.poll(() => held.length).toBe(2)
  hold = false
  for (const route of held) await route.continue()
  await expect.poll(() => drawn(shot)).toEqual([1600, 1000])
  await expect(page.getByRole('img', { name: 'Editor’s screenshot' })).toBeVisible()
  await expect.poll(() => drawn(card(page.locator('.phead')))).toEqual([1280, 800])
  expect([await shot.boundingBox(), await next.boundingBox()]).toEqual(before)
  await page.unroute('**/d/*')

  await page.goto(`${daemon.url}/settings/plugin/test.sender`)
  await expect(card(page.locator('.phead')).locator('svg')).toBeVisible()
  await expect(shot).toHaveCount(0)
  cpSync(join(root, 'agentloft.reply', 'card.png'), join(linked, 'card.png'))
  await page.reload()
  await expect.poll(() => drawn(card(page.locator('.phead')))).toEqual([1280, 800])
})

test('Discover shows a made card of each plugin, as wide as its place, over its words', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/plugins/discover`)
  const all = page.locator('.pcard')
  await expect(all).toHaveCount(2)
  for (const one of await all.all()) {
    await expect(card(one).locator('svg')).toBeVisible()
    const [outer, picture, words] = [(await one.boundingBox())!, (await card(one).boundingBox())!, (await one.locator('p').boundingBox())!]
    expect(picture.width).toBeCloseTo(outer.width - 2, 0)
    expect(picture.width / picture.height).toBeCloseTo(1.6, 1)
    expect(words.x).toBeGreaterThan(outer.x)
    expect(words.x + words.width).toBeLessThanOrEqual(outer.x + outer.width)
  }
})
