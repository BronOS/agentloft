// The keyboard schemes in a real window: a scheme picked in Settings takes effect at once, app keys never reach the
// program in a focused terminal, and no paste, program output or script can play a chord.

import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { ctrlKeysEverywhere, signIn } from './pages.ts'

let daemon: Daemon
let project: string
test.beforeAll(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
  project = (await daemon.seed(1)).project
})
test.afterAll(() => daemon?.stop())
// The DOM renderer keeps the terminal's text in the page, where the test can read it.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

/** A program that reads one byte in raw mode and prints it in hex ("got:0a"); it stays open with Run again. */
const READ_ONE = 'stty raw -echo; b=$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n"); stty sane; echo "got:$b"; exit 1'

async function reader(page: Page, title: string) {
  const owner = await daemon.owner()
  const { terminal } = await owner.call('terminal.open', {
    project,
    launch: { kind: 'command', argv: ['sh', '-c', READ_ONE] },
    title,
    cols: 100,
    rows: 30,
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminal}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toBeVisible()
  await screen.click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  return screen
}

const finder = (page: Page) => page.getByRole('dialog', { name: 'Search tabs' })

test('app keys do not reach the shell', async ({ page }) => {
  const screen = await reader(page, 'finder')
  // The finder opens from the focused terminal, and the program gets no byte of the chord.
  await page.keyboard.press('Control+Shift+KeyA')
  await expect(finder(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(finder(page)).toBeHidden()
  await screen.click()
  await page.keyboard.press('KeyX')
  await expect(screen).toContainText('got:78')
})

test('a scheme takes effect at once', async ({ page }) => {
  const screen = await reader(page, 'scheme')
  await page.evaluate(() => ((window as unknown as { unreloaded: boolean }).unreloaded = true))
  // Under Ctrl, Ctrl+J is the bottom panel's: the program does not get it.
  await page.keyboard.press('Control+KeyJ')
  await screen.click()
  await page.keyboard.press('KeyX')
  await expect(screen).toContainText('got:78')
  // Switched in Settings, in this window: Ctrl+Shift leaves every plain Ctrl key to the program.
  await page.keyboard.press('Control+Comma')
  await page.getByRole('link', { name: 'Keyboard' }).click()
  const scheme = page.getByRole('combobox', { name: 'Scheme' })
  await scheme.selectOption({ label: 'Ctrl+Shift keys' })
  await expect(page.getByText('This scheme takes 10 Ctrl keys from programs')).toBeHidden()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.press('Control+KeyJ')
  await expect(screen).toContainText('got:0a')
  expect(await page.evaluate(() => (window as unknown as { unreloaded?: boolean }).unreloaded)).toBe(true)
})

test('a chord inside a paste does nothing', async ({ page }) => {
  const owner = await daemon.owner()
  // A program prints Ctrl+Shift+A as a terminal would encode it, and its raw byte; then waits.
  const { terminal } = await owner.call('terminal.open', {
    project,
    launch: { kind: 'command', argv: ['sh', '-c', "printf 'out:\\033[27;6;65~\\001\\n'; cat >/dev/null"] },
    title: 'printer',
    cols: 100,
    rows: 30,
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminal}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toContainText('out:')
  await screen.click()
  // A paste carrying the same bytes, and a script's own key event: neither is a person's key.
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.setData('text/plain', '\u001b[27;6;65~\u0001')
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    for (const target of [document.activeElement!, window]) {
      target.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'A', ctrlKey: true, shiftKey: true, bubbles: true }))
    }
  })
  // Two frames on, nothing has opened; the real key then opens the finder.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  await expect(finder(page)).toBeHidden()
  await page.keyboard.press('Control+Shift+KeyA')
  await expect(finder(page)).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(1)
})

test('a key of the person’s own acts at once, its old one no more, and that outlives a reload', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/keyboard`)
  await page.getByRole('button', { name: 'Change: Search all tabs' }).click()
  const dialog = page.getByRole('dialog', { name: 'Search all tabs' })
  await expect(dialog.getByRole('button', { name: /^Key/ })).toBeFocused()
  await page.keyboard.press('Control+Alt+KeyG')
  await expect(dialog.getByText('Ctrl+Alt+G is free')).toBeVisible()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const screen = await reader(page, 'own-key')
  await page.keyboard.press('Control+Alt+KeyG')
  await expect(finder(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(finder(page)).toBeHidden()
  await screen.click()
  // Its old key opens nothing, and the program gets what is typed after it.
  await page.keyboard.press('Control+Shift+KeyA')
  await page.keyboard.press('KeyX')
  await expect(screen).toContainText('got:78')
  await expect(finder(page)).toBeHidden()
})
