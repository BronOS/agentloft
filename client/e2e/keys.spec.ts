import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())
// The DOM renderer keeps the terminal's text in the page, where the test can read it.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

/** Opens a command tab (it ends with a failure, so it stays open with Run again) and shows it. */
async function command(page: import('@playwright/test').Page, title: string, script: string) {
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const { terminal } = await owner.call('terminal.open', {
    project,
    launch: { kind: 'command', argv: ['sh', '-c', script] },
    title,
    cols: 100,
    rows: 30,
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminal}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toBeVisible()
  await screen.click()
  return screen
}

test('keys typed right after Run again reach the new run', async ({ page }) => {
  const screen = await command(page, 'asker', 'read x; echo "got:$x"; exit 1')
  await page.keyboard.type('first')
  await page.keyboard.press('Enter')
  await expect(screen).toContainText('got:first')
  await page.getByRole('button', { name: 'Run again' }).click()
  // As soon as the keys are back in the terminal, while the new run is still being attached.
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.type('second')
  await page.keyboard.press('Enter')
  await expect(screen).toContainText('got:second')
})

test('a paste over 64 KiB reaches the program whole', async ({ page }) => {
  // Raw mode: no line-length limit and no echo; the program counts what arrives.
  const screen = await command(page, 'counter', 'stty raw -echo; n=$(head -c 100000 | wc -c | tr -d " "); stty sane; echo "count:$n"; exit 1')
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.setData('text/plain', 'x'.repeat(70_000) + 'ж'.repeat(15_000))
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  // 70,000 one-byte and 15,000 two-byte characters: 100,000 bytes.
  await expect(screen).toContainText('count:100000', { timeout: 15_000 })
})
