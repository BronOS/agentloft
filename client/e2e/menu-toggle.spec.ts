import { expect, test, type Locator, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
})
test.afterAll(() => daemon?.stop())

/** A second click on a menu's trigger closes the menu; a third opens it again. */
async function toggles(page: Page, trigger: Locator, menu: Locator) {
  await trigger.click()
  await expect(menu).toBeVisible()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await trigger.click()
  await expect(menu).toBeHidden()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.click()
  await expect(menu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

test('every menu trigger in the top bar, beside the tabs and on them closes its menu on a second click; Enter toggles; Esc closes', async ({ page }) => {
  const seeded = await daemon.seed(4)
  const [t1, t2, t3, t4] = seeded.tabs
  const owner = await daemon.owner()
  await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t2! }, to: { kind: 'beside', pane: t1!, side: 'right' } })
  await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t4! }, to: { kind: 'into', target: { kind: 'terminal', terminal: t3! } } })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  const bar = page.getByRole('banner')
  await expect(bar).toBeVisible()

  const project = bar.getByRole('button', { name: /^Project: / })
  await toggles(page, project, page.getByRole('menu', { name: 'Projects' }))
  await expect(project).toBeFocused()
  await toggles(page, page.getByRole('main').getByRole('button', { name: 'New tab' }), page.getByRole('menu', { name: 'New tab' }))

  const tabs = page.getByRole('tablist', { name: 'Tabs' })
  await toggles(page, tabs.getByRole('button', { name: /panes in the split/ }), page.getByRole('menu', { name: /: 2 tabs$/ }).first())
  await toggles(page, tabs.getByRole('button', { name: /tabs in the group/ }), page.getByRole('menu', { name: /: 2 tabs$/ }).last())

  // From the keys: Enter opens it, and Enter on the trigger again closes it.
  const projects = page.getByRole('menu', { name: 'Projects' })
  await project.focus()
  await page.keyboard.press('Enter')
  await expect(projects).toBeVisible()
  await project.focus()
  await page.keyboard.press('Enter')
  await expect(projects).toBeHidden()
})
