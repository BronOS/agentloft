import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())

/** Opens shells with these titles in the daemon's first project; returns the project and the terminals. */
async function shells(...titles: string[]) {
  const owner = await daemon.owner()
  const project = (await owner.call('state.sync', {})).projects[0]!.id
  const terminals: number[] = []
  for (const title of titles)
    terminals.push((await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal)
  return { project, terminals }
}

const list = (page: Page) => page.getByRole('list', { name: 'Tabs' })
const row = (page: Page, title: string) => list(page).getByRole('button', { name: title, exact: true })
const labels = (page: Page) => list(page).locator('.vt .lbl')
const keys = (page: Page) => page.getByRole('main').locator('textarea.xterm-helper-textarea')

/** After a rename ends the keys are in the terminal, and no tab row is focused or shows a focus ring. */
async function keysInTerminal(page: Page) {
  await expect(keys(page)).toBeFocused()
  await page.waitForTimeout(150) // a late focus change would show here
  const where = await page.evaluate(() => ({
    inTerminal: !!document.activeElement?.closest('main .xterm'),
    ring: [...document.querySelectorAll('.tabs .vt')].some((r) => r.matches(':focus-visible, :focus')),
  }))
  expect(where).toEqual({ inTerminal: true, ring: false })
}

/** A double click as a person makes it: two presses about 150 ms apart, the second counted as the second click. */
async function doubleClick(page: Page, target: ReturnType<Page['locator']>) {
  const b = (await target.boundingBox())!
  await page.mouse.move(b.x + 30, b.y + b.height / 2)
  await page.mouse.down()
  await page.mouse.up()
  await page.waitForTimeout(150)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
}

test('a double click renames a tab in its row: Enter saves, Esc cancels, leaving the field saves, empty goes back', async ({ page }) => {
  const { project, terminals } = await shells('r1', 'r2')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminals[0]}`)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()

  // Enter saves; the keys go back to the terminal.
  await doubleClick(page, row(page, 'r1'))
  const field = list(page).getByRole('textbox', { name: 'Rename r1' })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('r1')
  await page.keyboard.type('build')
  await page.keyboard.press('Enter')
  await expect(row(page, 'build')).toBeVisible()
  await expect(page.getByRole('main').locator('.ch .title')).toHaveText('build')
  await keysInTerminal(page)

  // Esc cancels.
  await row(page, 'build').dblclick()
  await page.keyboard.type('nope')
  await page.keyboard.press('Escape')
  await expect(list(page).getByRole('textbox')).toHaveCount(0)
  await expect(row(page, 'build')).toBeVisible()
  await expect(labels(page)).not.toContainText(['nope'])
  await keysInTerminal(page)

  // Renaming a tab that is not on screen: the keys go back to the one that is.
  await doubleClick(page, row(page, 'r2'))
  await page.keyboard.press('End')
  await page.keyboard.type('-side')
  await page.keyboard.press('Enter')
  await expect(row(page, 'r2-side')).toBeVisible()
  await keysInTerminal(page)

  // Leaving the field saves.
  await row(page, 'build').dblclick()
  await page.keyboard.type('tests')
  await page.getByRole('main').locator('.xterm').click()
  await expect(row(page, 'tests')).toBeVisible()
  await keysInTerminal(page)

  // Empty goes back to the program's title.
  await row(page, 'tests').dblclick()
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await expect(row(page, 'tests')).toHaveCount(0)
  const back = list(page).locator(`.vt[data-terminal="${terminals[0]}"] .lbl`)
  await expect(back).not.toHaveText('')
  await expect(back).not.toHaveText('tests')
})

test('a double click on the title in the terminal header renames too', async ({ page }) => {
  const { project, terminals } = await shells('h1')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminals[0]}`)
  await page.getByRole('main').locator('.ch .title').dblclick()
  await expect(page.getByRole('main').getByRole('textbox', { name: 'Rename h1' })).toBeFocused()
  await page.keyboard.type('server')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main').locator('.ch .title')).toHaveText('server')
  await expect(row(page, 'server')).toBeVisible()
})

test('a right click on a tab row opens its menu: Rename…, Fit to this screen, Close tab', async ({ page }) => {
  const { project, terminals } = await shells('m1', 'm2')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminals[0]}`)

  await row(page, 'm2').click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'm2 actions' })
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem')).toHaveText(['Rename…', 'Fit to this screen', 'Close tab'])
  await expect(menu.getByRole('menuitem', { name: 'Rename…' })).toBeFocused()
  // Esc closes it, and focus goes back to the row.
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(row(page, 'm2')).toBeFocused()

  // Rename… opens the rename dialog for that tab; Enter renames, and the keys go to the terminal, not the row.
  await row(page, 'm2').click({ button: 'right' })
  await menu.getByRole('menuitem', { name: 'Rename…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename tab' })
  await expect(dialog.getByLabel('Tab name')).toBeFocused()
  await page.keyboard.press('End')
  await page.keyboard.type('b')
  await page.keyboard.press('Enter')
  await expect(row(page, 'm2b')).toBeVisible()
  await keysInTerminal(page)

  // The same from the … menu, and Esc in the dialog: the keys go back to the terminal too.
  await page.getByRole('button', { name: 'Tab actions' }).click()
  await page.getByRole('menuitem', { name: 'Rename…' }).click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await keysInTerminal(page)

  // Close tab closes it (a shell: no confirm).
  await row(page, 'm2b').click({ button: 'right' })
  await page.getByRole('menu', { name: 'm2b actions' }).getByRole('menuitem', { name: 'Close tab' }).click()
  await expect(row(page, 'm2b')).toHaveCount(0)
  await expect(row(page, 'm1')).toBeVisible()
})

test('a guest can do none of it', async ({ context }) => {
  const { project } = await shells('g1')
  const guest = await joinAsGuest(context, await daemon.invite({ project }))
  const g1 = row(guest, 'g1')
  await g1.dblclick()
  await expect(list(guest).getByRole('textbox')).toHaveCount(0)
  await g1.click({ button: 'right' })
  await expect(guest.getByRole('menu')).toHaveCount(0)
  await guest.getByRole('main').locator('.ch .title').dblclick()
  await expect(guest.locator('.title-edit')).toHaveCount(0)
})

test('cancelling the confirm for a running command puts the keys back in the terminal (Esc, or Enter on Cancel)', async ({ page }) => {
  const owner = await daemon.owner()
  const { project, terminals } = await shells('c1')
  const sleeper = (await owner.call('terminal.open', { project, launch: { kind: 'command', argv: ['sleep', '300'] }, title: 'sleeper', cols: 100, rows: 30 })).terminal
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminals[0]}`)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
  const confirm = page.getByRole('dialog', { name: 'Close sleeper?' })

  await row(page, 'sleeper').click({ button: 'right' })
  await page.getByRole('menu', { name: 'sleeper actions' }).getByRole('menuitem', { name: 'Close tab' }).click()
  await expect(confirm).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(confirm).toBeHidden()
  await keysInTerminal(page)

  await row(page, 'sleeper').click({ button: 'right' })
  await page.getByRole('menu', { name: 'sleeper actions' }).getByRole('menuitem', { name: 'Close tab' }).click()
  await expect(confirm.getByRole('button', { name: 'Close tab' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(confirm).toBeHidden()
  await expect(row(page, 'sleeper')).toBeVisible()
  await keysInTerminal(page)
  await owner.call('terminal.close', { terminal: sleeper })
})

