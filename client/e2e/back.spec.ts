import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeEach(async () => {
  daemon = await startDaemon()
  await daemon.seed(4)
})
test.afterEach(() => daemon?.stop())

const row = (page: Page, title: string) => page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: title, exact: true })
const on = (page: Page, title: string) => expect(page.getByRole('main', { name: title, exact: true })).toBeVisible()
async function go(page: Page, title: string): Promise<void> {
  await row(page, title).click()
  await on(page, title)
}

test('a tab that closes gives way to the one the person came from, then to the one before that', async ({ page }) => {
  await signIn(page, daemon)
  await go(page, 't3')
  await go(page, 't1')
  // Opened by someone else (a plugin, mostly), at the end of the row, and picked by the person.
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const open = async (title: string) => (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
  await open('ssh')
  await go(page, 'ssh')
  await page.getByRole('button', { name: 'Close ssh' }).click()
  await expect(row(page, 'ssh')).toHaveCount(0)
  await on(page, 't1')

  // Its program ends by itself: the same, with the keys.
  const again = await open('ssh2')
  await go(page, 'ssh2')
  await owner.call('terminal.close', { terminal: again })
  await expect(row(page, 'ssh2')).toHaveCount(0)
  await on(page, 't1')
  await page.getByRole('button', { name: 'Close t1' }).click()
  await expect(row(page, 't1')).toHaveCount(0)
  await on(page, 't3')
  await expect(page).toHaveURL(/\/t\/\d+$/)
})

test('a window that opens on a project shows the tab the person left', async ({ page }) => {
  await signIn(page, daemon)
  await go(page, 't2')
  await go(page, 't3')
  // As the desktop app opens it after a start: the address names the project alone.
  await page.goto(page.url().replace(/\/t\/\d+$/, ''))
  await on(page, 't3')
  // An overlay opened and ended there leaves it on show.
  await page.keyboard.press('Control+Backquote')
  await expect(page.locator('dialog.ovl')).toBeVisible()
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await expect(page.locator('dialog.ovl')).toBeHidden()
  await on(page, 't3')
  // The way back outlives the start, too.
  await page.getByRole('button', { name: 'Close t3' }).click()
  await on(page, 't2')
})

test('a page closed in the tab row gives way to the tab the person came from', async ({ page }) => {
  await signIn(page, daemon)
  await go(page, 't3')
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const { page: web } = await owner.call('browser.open', { project, address: '', new: true, place: 'tab' })
  await page.goto(page.url().replace(/\/t\/\d+$/, `/w/${web.id}`))
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(5)
  await owner.call('browser.close', { page: web.id })
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(4)
  await on(page, 't3')
})
