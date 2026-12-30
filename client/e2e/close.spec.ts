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
  const list = page.getByRole('tablist', { name: 'Tabs' })
  const row = (title: string) => list.getByRole('tab', { name: title, exact: true })
  const titles = () => list.locator('.tab .lbl').allTextContents()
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

  // A middle click on a tab closes it; a shell does not ask.
  await list.getByRole('tab', { name: 't4', exact: true }).click({ button: 'middle' })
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
  await expect(confirm.getByText(/is still running; closing stops it\.$/)).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toBeHidden()
  await expect.poll(async () => (await titles()).length).toBe(2)
  await page.getByRole('button', { name: `Close ${sleeper}` }).click()
  await confirm.getByRole('button', { name: 'Close tab' }).click()
  await expect.poll(titles).toEqual(['t3'])
  await expect(page.getByRole('main', { name: 't3' })).toBeVisible()
})

test('when the shown tab closes elsewhere, the one the person came from is shown, without the keys', async ({ page }) => {
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const open = async (title: string) =>
    (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
  const first = await open('a1')
  const second = await open('a2')
  await open('a3')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${second}`)
  await expect(page.getByRole('main', { name: 'a2' })).toBeVisible()
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
  const shownTitle = await page.getByRole('main').getAttribute('aria-label')
  // The person gives this terminal the keys, so a close elsewhere has keys it could wrongly pass on.
  await page.getByRole('main').locator('.xterm').click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()

  // Closed by another connection, as the daemon does when the program exits and the setting is on.
  await owner.call('terminal.close', { terminal: first })
  await expect(page.getByRole('main')).not.toHaveAttribute('aria-label', shownTitle!)
  await expect(page).toHaveURL(new RegExp(`/t/${second}$`))
  // Shown, without the keys: a close from elsewhere is no act of this window's person. A click gives them.
  const keys = page.getByRole('main').locator('textarea.xterm-helper-textarea')
  await expect(page.getByRole('main', { name: 'a2' })).toBeVisible()
  await expect(keys).not.toBeFocused()
  await page.getByRole('main').locator('.xterm').click()
  await expect(keys).toBeFocused()
  await page.keyboard.type('echo moved-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main').locator('.xterm')).toContainText('moved-42')
})

test('a shell that exits closes its tab whatever its status (the default), and the tab the person came from takes the keys; a failed command stays', async ({ page }) => {
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const open = async (title: string, argv?: string[]) =>
    (
      await owner.call('terminal.open', {
        project,
        launch: argv ? { kind: 'command', argv } : { kind: 'shell' },
        title,
        cols: 100,
        rows: 30,
      })
    ).terminal
  const shell = await open('b1')
  const next = await open('b2')
  const failed = await open('b3', ['sh', '-c', 'echo broke; exit 3'])
  await signIn(page, daemon)

  await page.goto(`${daemon.url}/p/${project}/t/${next}`)
  await expect(page.getByRole('main', { name: 'b2' })).toBeVisible()
  await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
  const keys = page.getByRole('main').locator('textarea.xterm-helper-textarea')
  await page.getByRole('main').locator('.xterm').click()
  await expect(keys).toBeFocused()
  await page.keyboard.type('false; exit')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/t/${next}$`))
  await expect(keys).toBeFocused()

  // The failed command keeps its tab, to show what went wrong.
  await page.goto(`${daemon.url}/p/${project}/t/${failed}`)
  await expect(page.getByRole('main', { name: 'b3' })).toBeVisible()
  await expect(page.getByText(/exited|ended/i).first()).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'Tabs' }).locator('.tab .lbl', { hasText: 'b3' })).toHaveCount(1)
})

test('a command that ends at once closes its tab, and the view goes back to the tab the person was on', async ({ page }) => {
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const open = async (title: string) =>
    (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
  const first = await open('q1')
  await open('q2')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(page.getByRole('main', { name: 'q1' })).toBeVisible()
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: 'Command…' }).click()
  const dialog = page.getByRole('dialog', { name: 'New tab: command' })
  await dialog.getByLabel('Command').fill('true')
  // The tabs the view shows, in order: the new tab is on screen only for a moment.
  const shown: string[] = []
  page.on('framenavigated', (f) => shown.push(/\/t\/(\d+)$/.exec(f.url())?.[1] ?? f.url()))
  await dialog.getByRole('button', { name: 'Start' }).click()
  // The view moves to the new tab; the tab closes (it succeeded, the default closes it), and the view goes back to
  // q1, not to the tab above the new one.
  await expect.poll(() => shown.length, { message: 'the view went to the new tab and on' }).toBeGreaterThanOrEqual(2)
  await page.waitForTimeout(500)
  expect(shown.slice(1)).toEqual([String(first)])
  await expect(page).toHaveURL(new RegExp(`/t/${first}$`))
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 'true', exact: true })).toHaveCount(0)
  await expect(page.getByRole('main', { name: 'q1' })).toBeVisible()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
})
