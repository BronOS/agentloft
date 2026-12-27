import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
})
test.afterAll(() => daemon?.stop())

test('after a restart the page says agentloft was updated only when the daemon serves another client build', async ({ page }) => {
  // The daemon's build id changes only with a rebuild, so the test plays the newer build: from `newer` on, every
  // welcome names another client. The restarts are real, and so is the reconnect.
  let newer = false
  let welcomes = 0
  const builds: string[] = []
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => {
      if (typeof m === 'string' && m.includes('"welcome"')) {
        const msg = JSON.parse(m) as { type: string; client: string }
        if (msg.type === 'welcome') {
          welcomes++
          builds.push(msg.client)
          if (newer) return ws.send(JSON.stringify({ ...msg, client: 'f'.repeat(64) }))
        }
      }
      ws.send(m)
    })
  })
  const bar = page.getByRole('status').filter({ hasText: 'agentloft was updated.' })
  await signIn(page, daemon)
  expect(welcomes).toBe(1)
  // The daemon's own id: a sha256 of the embedded client.
  expect(builds[0]).toMatch(/^[0-9a-f]{64}$/)

  // The same build after a restart: no bar.
  await daemon.restart()
  await expect.poll(() => welcomes, { timeout: 15_000 }).toBe(2)
  await expect(page.getByText('Reconnecting to agentloft…')).toHaveCount(0)
  await expect(bar).toHaveCount(0)

  // Another build: the bar, on the main page and in Settings, until the person reloads.
  newer = true
  await daemon.restart()
  await expect(bar).toBeVisible({ timeout: 15_000 })
  // Settings is an item of the project menu.
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page.getByRole('complementary', { name: 'Settings' })).toBeVisible()
  await expect(bar).toBeVisible()
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByRole('complementary', { name: 'Settings' })).toBeVisible()
  await expect.poll(() => welcomes).toBeGreaterThanOrEqual(4)
  await expect(bar).toHaveCount(0)
})

test('a dialog whose part no longer comes says so, and the window goes on', async ({ page }, info) => {
  const seeded = await daemon.seed(1)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  await page.route('**/assets/InviteDialog-*', (r) => r.abort())
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'This could not be loaded' })
  await expect(dialog).toBeVisible()
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: info.outputPath(`not-loaded-${scheme}.png`) })
  }
  await dialog.getByRole('button', { name: 'Close' }).last().click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('main')).toBeVisible()
})
