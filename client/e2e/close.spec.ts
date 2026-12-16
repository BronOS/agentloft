import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

// xterm draws with WebGL, which leaves no text to read: these tests turn WebGL off, so it falls back to its DOM
// renderer, and the shell's output is text in the page.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(4)
})
test.afterAll(() => daemon?.stop())

test('closing tabs: the x, a middle click, the confirm for a running command, and where focus goes', async ({ page }) => {
  await signIn(page, daemon)
  const list = page.getByRole('list', { name: 'Tabs' })
  const row = (title: string) => list.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) })
  const titles = () => list.locator('.vt .lbl').allTextContents()
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()

  // The x of another tab: it closes, and the shown tab stays.
  await row('t2').hover()
  await page.getByRole('button', { name: 'Close t2' }).click()
  await expect.poll(titles).toEqual(['t1', 't3', 't4'])
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()

  // The x of the shown tab: the next one below is shown, and typing goes to it.
  await page.getByRole('button', { name: 'Close t1' }).click()
  await expect.poll(titles).toEqual(['t3', 't4'])
  await expect(page.getByRole('main', { name: 't3' })).toBeVisible()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.type('echo next-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main', { name: 't3' }).locator('.xterm')).toContainText('next-42')

  // A middle click on a row closes it; a shell does not ask.
  await list.getByRole('button', { name: 't4', exact: true }).click({ button: 'middle' })
  await expect.poll(titles).toEqual(['t3'])
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // A command still running asks first: Cancel keeps it, Close ends it.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  await page.keyboard.type('sleep 300')
  await page.getByRole('button', { name: 'Start' }).click()
  await expect.poll(async () => (await titles()).length).toBe(2)
  const sleeper = (await titles()).find((t) => t.startsWith('sleep'))!
  await page.getByRole('button', { name: `Close ${sleeper}` }).click()
  const confirm = page.getByRole('dialog', { name: `Close ${sleeper}?` })
  await expect(confirm).toBeVisible()
  await expect(confirm.getByText('It is still running.')).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toBeHidden()
  await expect.poll(async () => (await titles()).length).toBe(2)
  await page.getByRole('button', { name: `Close ${sleeper}` }).click()
  await confirm.getByRole('button', { name: 'Close tab' }).click()
  await expect.poll(titles).toEqual(['t3'])
  await expect(page.getByRole('main', { name: 't3' })).toBeVisible()
})
