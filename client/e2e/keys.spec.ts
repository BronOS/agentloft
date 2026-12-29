import { existsSync, readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { catTo, topTab } from './goals/layout-helpers.ts'
import { ownSettings, signIn } from './pages.ts'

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

for (const preset of ['cmd', 'ctrl', 'ctrlShift'] as const) {
  test(`the keys that switch tabs type nothing in the terminal that has the keys (${preset})`, async ({ page, context }) => {
    const owner = await daemon.owner()
    const project = (await owner.call('state.sync', {})).projects[0]!.id
    const made = async (title: string) => (await owner.call('terminal.open', { project, launch: catTo(`${daemon.home}/${title}`), title, cols: 80, rows: 24 })).terminal
    const names = [`one-${preset}`, `two-${preset}`] as const
    const one = await made(names[0])
    await made(names[1])
    const written = (name: string) => (existsSync(`${daemon.home}/${name}`) ? readFileSync(`${daemon.home}/${name}`, 'utf8') : '')
    await ownSettings(context, { preset })
    await signIn(page, daemon)
    await page.goto(`${daemon.url}/p/${project}/t/${one}`)
    const keys = page.getByRole('main').locator('textarea.xterm-helper-textarea')
    // Each of the two was on show, so that the next one is the other.
    await topTab(page, names[1]).click()
    await topTab(page, names[0]).click()
    await expect(keys).toBeFocused()
    const had = { [names[0]]: '', [names[1]]: '' }
    let at = 0
    for (const chord of ['Control+Tab', 'Control+Shift+BracketRight', 'Control+Tab']) {
      await page.keyboard.press(chord)
      at = 1 - at
      await expect(topTab(page, names[at]!), chord).toHaveAttribute('aria-selected', 'true')
      await expect(keys).toBeFocused()
      // What is typed next is all that came: the key before it would have come first.
      await page.keyboard.type('x')
      had[names[at]!] += 'x'
      await expect.poll(() => written(names[at]!), chord).toBe(had[names[at]!])
      expect(written(names[1 - at]!), chord).toBe(had[names[1 - at]!])
    }
    // Back through the list, which Esc closes with nothing changed.
    for (const chord of ['Control+Shift+Tab', 'Control+Shift+BracketLeft']) {
      await page.keyboard.down('Control')
      await page.keyboard.press(chord.replace('Control+', ''))
      await expect(page.getByRole('dialog', { name: 'Switch tab' }), chord).toBeVisible()
      await page.keyboard.press('Escape')
      await page.keyboard.up('Control')
      await expect(page.getByRole('dialog', { name: 'Switch tab' })).toBeHidden()
      await page.getByRole('main').locator('.xterm').click()
      await expect(keys).toBeFocused()
      await page.keyboard.type('y')
      had[names[at]!] += 'y'
      await expect.poll(() => written(names[at]!), chord).toBe(had[names[at]!])
    }
  })
}
