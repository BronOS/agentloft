import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'

// xterm draws with WebGL, which leaves no text to read: these tests turn WebGL off, so it falls back to its DOM
// renderer, and the shell's output is text in the page.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(12)
})
test.afterAll(() => daemon?.stop())

test('switching 10 tabs quickly attaches once; only the visible one is attached', async ({ page }) => {
  const socket = await watchSocket(page)
  await page.goto(await daemon.ownerLink())
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await expect.poll(() => socket.count('terminal.attach')).toBe(1)

  // Ten switches inside the debounce: → walks the tab row.
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't1', exact: true }).focus()
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('main', { name: 't11' })).toBeVisible()
  await expect.poll(() => socket.count('terminal.attach')).toBe(2)
  await page.waitForTimeout(500)
  expect(socket.count('terminal.attach')).toBe(2)
  expect(socket.count('terminal.detach')).toBe(1)

  // The shell answers in the visible tab.
  const terminal = page.getByRole('main', { name: 't11' })
  await terminal.click()
  await page.keyboard.type('echo e2e-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(terminal.locator('.xterm')).toContainText('e2e-42')
  expect(seeded.tabs).toHaveLength(12)
})

test('a tab opened from the + menu starts and is shown', async ({ page }) => {
  await signIn(page, daemon)
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  await page.keyboard.type('sh -c "echo from-argv; sleep 30"')
  await page.getByRole('button', { name: 'Start' }).click()
  await expect(page.getByRole('main').locator('.xterm')).toContainText('from-argv')
})
