// The tab switcher (Ctrl+Tab): every tab is in it, whatever it holds, and one press and release goes back and forth
// between the two last on show.

import type { Client } from '@agentloft/sdk/client.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject, tabRow } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
})
test.afterAll(() => daemon?.stop())

/** A row of a group of two terminals and two pages, the window on the group. */
async function row(page: Page, name: string) {
  const { project, tabs } = await freshProject(daemon, owner, name, 2)
  const [t1, t2] = tabs as [number, number]
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'into', target: { kind: 'terminal', terminal: t1 } } })
  const web: number[] = []
  for (let i = 0; i < 2; i++) web.push((await owner.call('browser.open', { project, address: '', place: 'tab', new: true })).page.id)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  const tab = (i: number) => tabRow(page).getByRole('tab').nth(i)
  await expect(tab(0)).toHaveAttribute('aria-selected', 'true')
  await expect(tab(2)).toBeVisible()
  return { project, t1, t2, web, tab }
}
const on = async (tab: (i: number) => ReturnType<Page['locator']>, i: number) => expect(tab(i)).toHaveAttribute('aria-selected', 'true')

test('it lists pages beside the terminals, each group’s members too', async ({ page }) => {
  await row(page, 'lists')
  await page.keyboard.down('Control')
  await page.keyboard.press('Tab')
  const list = page.getByRole('dialog', { name: 'Switch tab' })
  await expect(list.getByRole('option')).toHaveCount(4)
  await expect(list.getByRole('option', { name: 'Browser' })).toHaveCount(2)
  await page.keyboard.press('Escape')
  await page.keyboard.up('Control')
  await expect(list).toBeHidden()
})

test('one press and release goes between the two last on show: a page and a terminal, then two pages', async ({ page }) => {
  const { tab } = await row(page, 'back-and-forth')
  await tab(2).click()
  await on(tab, 2)
  for (const at of [0, 2, 0, 2]) {
    await page.keyboard.press('Control+Tab')
    await on(tab, at)
  }
  await tab(1).click()
  await on(tab, 1)
  for (const at of [2, 1, 2]) {
    await page.keyboard.press('Control+Tab')
    await on(tab, at)
  }
  // Held, the second press goes one further back: the terminal's group.
  await page.keyboard.down('Control')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.up('Control')
  await on(tab, 0)
})

test('Ctrl let go before the list is drawn still picks', async ({ page }) => {
  const { tab } = await row(page, 'quick')
  await tab(1).click()
  await on(tab, 1)
  // Both in one task: nothing is drawn between them.
  await page.evaluate(() => {
    const at = document.activeElement ?? document.body
    at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', ctrlKey: true, bubbles: true, cancelable: true }))
    at.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft', bubbles: true }))
  })
  await on(tab, 0)
  await expect(page.getByRole('dialog', { name: 'Switch tab' })).toBeHidden()
})

test('presses right after each other each switch', async ({ page }) => {
  const { tab } = await row(page, 'rapid')
  await tab(2).click()
  await on(tab, 2)
  for (let i = 0; i < 7; i++) await page.keyboard.press('Control+Tab')
  await on(tab, 0)
  // One more, so that a press lost on the way would show whichever tab it left.
  await page.keyboard.press('Control+Tab')
  await on(tab, 2)
  await expect(page.getByRole('dialog', { name: 'Switch tab' })).toBeHidden()
})
