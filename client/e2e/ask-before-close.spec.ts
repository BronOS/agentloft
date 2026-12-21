import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
})
test.afterAll(() => daemon?.stop())

const list = (page: Page) => page.getByRole('tablist', { name: 'Tabs' })
const titles = (page: Page) => list(page).locator('.tab .lbl').allTextContents()
const closeX = async (page: Page, title: string) => {
  await list(page).getByRole('tab', { name: title, exact: true }).hover()
  await page.getByRole('button', { name: `Close ${title}` }).click()
}

test('ask before closing a tab: not again in this project, set back in Settings, and Always', async ({ page }) => {
  const { project } = await daemon.seed(1)
  const owner = await daemon.owner()
  const sleeper = (title: string) =>
    owner.call('terminal.open', { project, launch: { kind: 'command', argv: ['sleep', '300'] }, title, cols: 100, rows: 30 })
  const own = async () => (await owner.call('state.sync', {})).projects.find((p) => p.id === project)?.askBeforeClose
  await sleeper('s1')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  await expect(list(page).getByRole('tab', { name: 's1', exact: true })).toBeVisible()

  // By default a running command asks: the tab named, what closing stops, Cancel with the keys, the box unticked.
  await closeX(page, 's1')
  const confirm = page.getByRole('dialog', { name: 'Close s1?' })
  await expect(confirm.getByText('▲ s1 is still running; closing stops it.')).toBeVisible()
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused()
  const never = confirm.getByRole('checkbox', { name: 'Don’t ask again in this project' })
  await expect(never).not.toBeChecked()
  // Ticked and closed: the tab goes, and this project closes without asking from now on.
  await never.check()
  await confirm.getByRole('button', { name: 'Close tab' }).click()
  await expect.poll(() => titles(page)).toEqual(['t1'])
  await expect.poll(own).toBe('never')
  await sleeper('s2')
  await closeX(page, 's2')
  await expect.poll(() => titles(page)).toEqual(['t1'])
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // Settings › Projects shows it and sets it back; then a running command asks again.
  await page.goto(`${daemon.url}/settings/projects`)
  const harbor = page.getByRole('region', { name: 'Ask before closing a tab' }).getByRole('combobox', { name: 'harbor' })
  await expect(harbor).toHaveValue('never')
  await harbor.selectOption('global')
  await expect.poll(own).toBeUndefined()
  await sleeper('s3')
  await page.goto(`${daemon.url}/p/${project}`)
  await closeX(page, 's3')
  await page.getByRole('dialog', { name: 'Close s3?' }).getByRole('button', { name: 'Close tab' }).click()
  await expect.poll(() => titles(page)).toEqual(['t1'])

  // Always, in Appearance: even an idle shell asks, without the line about stopping it.
  await page.goto(`${daemon.url}/settings/appearance`)
  await page.getByRole('combobox', { name: 'Ask before closing a tab' }).selectOption('always')
  await expect.poll(async () => (await owner.call('state.sync', {})).settings?.askBeforeClose).toBe('always')
  await page.goto(`${daemon.url}/p/${project}`)
  await closeX(page, 't1')
  const idle = page.getByRole('dialog', { name: 'Close t1?' })
  await expect(idle).toBeVisible()
  await expect(idle.getByText(/still running/)).toHaveCount(0)
  await idle.getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(() => titles(page)).toEqual(['t1'])
})
