import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

// xterm draws with WebGL, which leaves no text to read: these tests turn WebGL off, so it falls back to its DOM
// renderer, and the shell's output is text in the page.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

test('keys go to the tab a person picks or opens', async ({ page }) => {
  await signIn(page, daemon)
  const shown = (title: string) => page.getByRole('main', { name: title }).locator('.xterm')
  const keys = page.getByRole('main').locator('textarea.xterm-helper-textarea')
  const say = async (word: string) => {
    await expect(keys).toBeFocused()
    await page.keyboard.type(`echo ${word}-$((6*7))`)
    await page.keyboard.press('Enter')
  }

  // A click in the tab list.
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't2', exact: true }).click()
  await expect(page.getByRole('main', { name: 't2' })).toBeVisible()
  await say('clicked')
  await expect(shown('t2')).toContainText('clicked-42')

  // A pick in the finder.
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Search all tabs…' }).click()
  await page.keyboard.type('t1')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await say('found')
  await expect(shown('t1')).toContainText('found-42')

  // A new shell from the New tab menu.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Shell/ }).click()
  const fresh = page.getByRole('main').locator('.xterm')
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(3)
  await expect(page.getByRole('main', { name: /^(?!t1$|t2$)/ })).toBeVisible()
  await say('opened')
  await expect(fresh).toContainText('opened-42')
})
