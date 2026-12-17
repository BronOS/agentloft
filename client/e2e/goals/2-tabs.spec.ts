// Goal 2: add a project folder by path, then open a Shell tab, a menu entry and "Command…" from the + menu. The tabs
// show in the order opened, and the project dropdown follows the mock-up. A command runs as argv, never through a
// shell: an argument with `;` is one argument.

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, fileText, screen, sync, test } from './helpers.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
})
test.afterAll(() => daemon?.stop())

test('add a folder by path, open Shell, a menu entry and a Command; the tabs keep that order', async ({ page }) => {
  mkdirSync(join(daemon.home, 'lantern'), { recursive: true })
  await signIn(page, daemon)

  // A project by path, from the rail; "~" is the daemon's home.
  await page.getByRole('navigation', { name: 'Open projects' }).getByRole('button', { name: 'Open a project' }).click()
  const open = page.getByRole('dialog', { name: 'Open a project' })
  await open.getByRole('textbox').fill('~/lantern')
  await open.getByRole('button', { name: 'Open' }).click()
  await expect(page.locator('.proj-btn .name')).toHaveText('lantern')
  await expect(page.getByText('No tabs in this project')).toBeVisible()

  // A menu entry, added the way a person does: Settings › New tab menu › Add entry.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Edit this menu/ }).click()
  await page.getByRole('button', { name: 'Add entry' }).click()
  const add = page.getByRole('dialog', { name: 'Add to the New tab menu' })
  await add.getByLabel('Name in the menu').fill('hi')
  await add.getByRole('textbox', { name: 'Command' }).fill(`sh -c 'echo hi-from-menu; sleep 600'`)
  await add.getByRole('button', { name: 'Add' }).click()
  await expect(add).toBeHidden()
  await page.getByRole('link', { name: /Back to/ }).or(page.getByRole('button', { name: /Back to/ })).first().click()
  await expect(page.locator('.proj-btn .name')).toHaveText('lantern')

  // 1. Shell.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /^Shell/ }).click()
  await expect(page.getByRole('main', { name: 'Shell' })).toBeVisible()

  // 2. The menu entry.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /^hi/ }).click()
  await expect(page.getByRole('main', { name: 'hi' })).toBeVisible()
  await expect(screen(page)).toContainText('hi-from-menu')

  // 3. "Command…": quotes group words, nothing is expanded, and `;` is just a character.
  const out = join(daemon.home, 'lantern', 'argv.txt')
  const pwned = join(daemon.home, 'lantern', 'PWNED')
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  const line = `sh -c 'printf "[%s]\\n" "$@" > ${out}; sleep 600' argv0 "a; touch ${pwned}" '$HOME' "c d" e\\ f`
  await page.keyboard.type(line)
  await page.getByRole('button', { name: 'Start' }).click()
  expect((await fileText(out)).trimEnd().split('\n')).toEqual([`[a; touch ${pwned}]`, '[$HOME]', '[c d]', '[e f]'])
  expect(existsSync(pwned)).toBe(false)

  // The order shown is the order opened, and it is the daemon's order too.
  const list = page.getByRole('list', { name: 'Tabs' })
  const titles = await list.locator('.vt .lbl').allTextContents()
  expect(titles).toHaveLength(3)
  expect(titles.slice(0, 2)).toEqual(['Shell', 'hi'])
  const state = await sync(await daemon.owner())
  const lantern = state.projects.find((p) => p.name === 'lantern')!
  const tabs = state.tabs.filter((t) => t.project === lantern.id)
  expect(tabs.map((t) => t.title)).toEqual(titles)
  expect(tabs.map((t) => t.kind)).toEqual(['shell', 'command', 'command'])
  expect(tabs[2]!.argv).toEqual(['sh', '-c', `printf "[%s]\\n" "$@" > ${out}; sleep 600`, 'argv0', `a; touch ${pwned}`, '$HOME', 'c d', 'e f'])
})

test('the project dropdown: projects with tab counts, the others’ first four tabs, then the project actions', async ({ page }) => {
  const client = await daemon.owner()
  const seeded = await daemon.seed(1)
  for (let i = 1; i <= 6; i++) {
    await client.call('terminal.open', { project: seeded.other, launch: { kind: 'shell' }, title: `o${i}`, cols: 80, rows: 24 })
  }
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  await expect(page.locator('.proj-btn .name')).toHaveText('harbor')

  await page.locator('.proj-btn').click()
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByText('Projects', { exact: true })).toBeVisible()
  const current = menu.getByRole('menuitemradio', { name: /harbor/ })
  await expect(current).toHaveAttribute('aria-checked', 'true')
  await expect(current).toContainText('1 tab')
  await expect(menu.getByRole('menuitemradio', { name: /tidepool/ })).toContainText('6 tabs')
  // The other project's first four tabs, then "2 more…".
  for (const t of ['o1', 'o2', 'o3', 'o4']) await expect(menu.getByRole('menuitem', { name: t, exact: true })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'o5', exact: true })).toHaveCount(0)
  await expect(menu.getByRole('menuitem', { name: '2 more…' })).toBeVisible()
  for (const action of ['Open a folder…', 'Share harbor…', 'Colour…', /Close project/]) {
    await expect(menu.getByRole('menuitem', { name: action })).toBeVisible()
  }

  // A tab of the other project is one click away.
  await menu.getByRole('menuitem', { name: 'o3', exact: true }).click()
  await expect(page.locator('.proj-btn .name')).toHaveText('tidepool')
  await expect(page.getByRole('main', { name: 'o3' })).toBeVisible()
})
