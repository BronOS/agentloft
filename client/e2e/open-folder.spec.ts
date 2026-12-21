// Open a project: the folder field completes folders from the daemon as the person types, with the keys of a
// combobox, inside the modal dialog (Esc closes the list before the dialog).
import { expect, test } from '@playwright/test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
let root: string
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'al-folders-')))
  for (const f of ['alpha', 'Alpine', 'beta', '.hidden', 'alpha/inner']) mkdirSync(join(root, f))
})
test.afterAll(() => {
  daemon?.stop()
  if (root) rmSync(root, { recursive: true, force: true })
})

test('folders complete as the person types: ↓, Tab, Enter and Esc, then Open opens the folder taken', async ({ page }) => {
  await signIn(page, daemon)
  await page.getByRole('banner').getByRole('button', { name: /^Project/ }).click()
  await page.getByRole('menuitem', { name: /Open a folder/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Open a project' })
  const field = dialog.getByRole('combobox', { name: 'Folder on this computer' })
  await expect(field).toBeFocused()
  await field.fill(`${root}/al`)
  const list = dialog.getByRole('listbox', { name: 'Folders' })
  await expect(list.getByRole('option')).toHaveText(['alpha', 'Alpine'])
  // Tab completes as far as the two agree; Esc closes the list and the dialog stays.
  await page.keyboard.press('Tab')
  await expect(field).toHaveValue(`${root}/alp`)
  await expect(field).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(dialog).toBeVisible()
  // ↓ opens it again; Enter takes the active one, and its own folders come next.
  await page.keyboard.press('ArrowDown')
  await expect(list.getByRole('option', { name: 'alpha' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue(`${root}/alpha/`)
  await expect(dialog).toBeVisible()
  await expect(list.getByRole('option')).toHaveText(['inner'])
  // No folder active: Enter opens the folder typed, without its last slash.
  await page.keyboard.press('Escape')
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  const owner = await daemon.owner()
  const folders = (await owner.call('state.sync', {})).projects.map((p) => p.folder)
  expect(folders).toContain(join(root, 'alpha'))
})

test('a dot-folder is listed only once the typed name starts with a dot; a second Esc closes the dialog', async ({ page }) => {
  await signIn(page, daemon)
  await page.getByRole('banner').getByRole('button', { name: /^Project/ }).click()
  await page.getByRole('menuitem', { name: /Open a folder/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Open a project' })
  const field = dialog.getByRole('combobox', { name: 'Folder on this computer' })
  const list = dialog.getByRole('listbox', { name: 'Folders' })
  await field.fill(`${root}/`)
  await expect(list.getByRole('option')).toHaveText(['alpha', 'Alpine', 'beta'])
  await field.fill(`${root}/.`)
  await expect(list.getByRole('option')).toHaveText(['.hidden'])
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})
