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

test('a double click renames a tab in its row: Enter saves, Esc cancels, leaving the field saves, empty goes back', async ({ page }) => {
  const { project, terminals } = await shells('r1', 'r2')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${terminals[0]}`)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()

  // Enter saves; the keys go back to the terminal.
  await row(page, 'r1').dblclick()
  const field = list(page).getByRole('textbox', { name: 'Rename r1' })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('r1')
  await page.keyboard.type('build')
  await page.keyboard.press('Enter')
  await expect(row(page, 'build')).toBeVisible()
  await expect(page.getByRole('main').locator('.ch .title')).toHaveText('build')
  await expect(keys(page)).toBeFocused()

  // Esc cancels.
  await row(page, 'build').dblclick()
  await page.keyboard.type('nope')
  await page.keyboard.press('Escape')
  await expect(list(page).getByRole('textbox')).toHaveCount(0)
  await expect(row(page, 'build')).toBeVisible()
  await expect(labels(page)).not.toContainText(['nope'])

  // Leaving the field saves.
  await row(page, 'build').dblclick()
  await page.keyboard.type('tests')
  await page.getByRole('main').locator('.xterm').click()
  await expect(row(page, 'tests')).toBeVisible()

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

  // Rename… opens the rename dialog for that tab.
  await row(page, 'm2').click({ button: 'right' })
  await menu.getByRole('menuitem', { name: 'Rename…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename tab' })
  await dialog.getByLabel('Tab name').fill('m2b')
  await dialog.getByRole('button', { name: 'Rename' }).click()
  await expect(row(page, 'm2b')).toBeVisible()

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
