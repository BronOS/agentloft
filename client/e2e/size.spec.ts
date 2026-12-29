import type { Launch } from '@agentloft/sdk/protocol.gen.ts'
import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { freshProject, open, panelButton, rightPanel, topTab } from './goals/layout-helpers.ts'
import { signIn, watchSocket } from './pages.ts'

// Terminal text is read from the page, so the text drawing without WebGL.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(0)
})
test.afterAll(() => daemon?.stop())

test('on a fresh page, a new shell tab gets the size of the pane', async ({ page }) => {
  const socket = await watchSocket(page)
  await signIn(page, daemon)
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Shell/ }).click()

  const screen = page.getByRole('main').locator('.xterm-screen')
  await expect(screen).toBeVisible()
  // The pane's size in cells, as the page measures it, is the size the terminal ends up with.
  await expect.poll(() => socket.size()?.cols ?? 0).toBeGreaterThan(40)
  await expect.poll(() => socket.size()?.rows ?? 0).toBeGreaterThan(10)
  const pane = (await page.getByRole('main').locator('.pane').boundingBox())!
  const box = (await screen.boundingBox())!
  // The terminal fills the pane's width to within a few cells, not a corner of it.
  expect(box.width).toBeGreaterThan(pane.width * 0.8)
  expect(box.height).toBeGreaterThan(pane.height * 0.7)
})

/** A program that asks for every move of the mouse, as Claude Code does, and draws nothing by itself. */
const MOUSE: Launch = { kind: 'command', argv: ['sh', '-c', "printf '\\033[?1003h\\033[?1006hmouse-here'; stty raw -echo; exec cat > /dev/null"] }

test('a tab whose size nobody owns takes the window’s when it is shown, with no key and no move of the mouse', async ({ page }) => {
  const owner = await daemon.owner()
  const { project } = await freshProject(daemon, owner, 'widths', 0)
  await open(owner, project, 'one', { launch: MOUSE })
  await open(owner, project, 'two', { launch: MOUSE })
  await open(owner, project, 'docked', { launch: MOUSE, place: { kind: 'dock', where: 'right' } })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const main = page.getByRole('main')
  const width = async (what: string) => (await main.locator(what).boundingBox())?.width ?? 0
  /** How much of its pane the terminal leaves empty at the right: at most a few columns, once it has the pane's size. */
  const left = async () => (await width('.pane')) - (await width('.xterm-screen'))
  const fits = () => expect.poll(async () => Math.round(Math.abs(await left()))).toBeLessThan(40)
  const panel = panelButton(page, 'Right panel')
  if ((await rightPanel(page).count()) === 0) await panel.click()
  await expect(rightPanel(page)).toBeVisible()
  for (const name of ['one', 'two']) {
    await topTab(page, name).click()
    await expect(main.locator('.xterm-rows')).toContainText('mouse-here')
    // The person works in it beside the panel: it is as wide as there.
    await page.keyboard.press('a')
    await fits()
  }
  const narrow = await width('.xterm-screen')

  await panel.click()
  await expect(rightPanel(page)).toBeHidden()
  await fits()
  expect(await width('.xterm-screen')).toBeGreaterThan(narrow + 100)
  await topTab(page, 'one').click()
  await expect(topTab(page, 'one')).toHaveAttribute('aria-selected', 'true')
  await page.waitForTimeout(500)
  await fits()
  expect(await width('.xterm-screen')).toBeGreaterThan(narrow + 100)
})

test('a tab that another window owns the size of keeps it when this one shows it', async ({ page, browser }) => {
  const owner = await daemon.owner()
  const { project, tabs } = await freshProject(daemon, owner, 'two-windows', 1)
  const first = await watchSocket(page)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${tabs[0]}`)
  await expect(page.getByRole('main').locator('.xterm-screen')).toBeVisible()
  await page.getByRole('main').locator('.xterm-screen').click()
  await page.keyboard.press('a')
  await expect.poll(() => first.size()?.owner ?? null).not.toBeNull()
  const before = first.size()!

  const context = await browser.newContext({ viewport: { width: 700, height: 500 } })
  const other = await context.newPage()
  const second = await watchSocket(other)
  await signIn(other, daemon)
  await other.goto(`${daemon.url}/p/${project}/t/${tabs[0]}`)
  await expect(other.getByText('Sized for another screen')).toBeVisible()
  // Its pane is measured and told by now; a size taken would name this window's connection as its owner.
  await other.waitForTimeout(400)
  expect(second.size()).toMatchObject({ cols: before.cols, rows: before.rows, owner: before.owner })
  expect(first.size()).toEqual(before)
  await context.close()
})
