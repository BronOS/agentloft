import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { installTestPlugins, openView, pluginDaemon, showProject, signInTrusted, untilReady, viewsOf } from './goals/plugin-helpers.ts'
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

  // Always, in General: even an idle shell asks, without the line about stopping it.
  await page.goto(`${daemon.url}/settings/general`)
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

test('a shell asks while a program runs in it, as a tab and in the bottom panel; at its prompt it closes at once', async ({ page }) => {
  const d = await startDaemon()
  try {
    const { project } = await d.seed(1)
    const owner = await d.owner()
    const shell = async (title: string) => (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
    const running = async (terminal: number) => (await owner.call('terminal.foreground', { terminal })).program
    const [busy, idle, docked] = [await shell('job'), await shell('idle'), await shell('docked')]
    await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: docked }, to: { kind: 'dock', where: 'bottom' } })
    await signIn(page, d)
    await page.goto(`${d.url}/p/${project}/t/${busy}`)
    for (const [t, name] of [[busy, 'job'], [docked, 'docked']] as const) {
      const pane = page.locator(`.pane[data-terminal="${t}"]`).first()
      await expect(pane, name).toBeVisible()
      await pane.click()
      await page.keyboard.type('sleep 300')
      await page.keyboard.press('Enter')
      await expect.poll(() => running(t), name).toBe('sleep')
    }

    // The tab: asked, with the program named; Cancel keeps it running.
    await closeX(page, 'job')
    const job = page.getByRole('dialog', { name: 'Close job?' })
    await expect(job.getByText('▲ sleep in job is still running; closing stops it.')).toBeVisible()
    await job.getByRole('button', { name: 'Cancel' }).click()
    expect(await running(busy)).toBe('sleep')

    // The same in the bottom panel, with the shell hidden and only its button left; Close tab closes it.
    const button = page.locator('.pstrip.bottom .psb', { hasText: 'docked' })
    await button.click()
    await expect(page.locator(`.pane[data-terminal="${docked}"]`)).toBeHidden()
    await button.hover()
    await button.locator('.cx').click()
    const inPanel = page.getByRole('dialog', { name: 'Close docked?' })
    await expect(inPanel.getByText('▲ sleep in docked is still running; closing stops it.')).toBeVisible()
    await inPanel.getByRole('button', { name: 'Close tab' }).click()
    await expect.poll(async () => (await owner.call('state.sync', {})).tabs.some((t) => t.terminal === docked)).toBe(false)

    // At its prompt: closed at once.
    expect(await running(idle)).toBeUndefined()
    await closeX(page, 'idle')
    await expect.poll(() => titles(page)).toEqual(['t1', 'job'])
    await expect(page.getByRole('dialog')).toHaveCount(0)
  } finally {
    await d.stop()
  }
})

test('under Always a plugin view tab asks too; Cancel keeps it, Close tab closes it', async ({ context, page }) => {
  const d = await pluginDaemon()
  try {
    const { project } = await d.seed(1)
    await installTestPlugins(d, [project])
    const owner = await d.owner()
    await owner.call('settings.set', { key: 'askBeforeClose', value: 'always' })
    const placement = await openView(owner, project, 'tab', 'tab')
    await signInTrusted(context, page, d)
    await showProject(page, d, project)
    const tab = list(page).getByRole('tab', { name: /Probe panel/ })
    await tab.click()
    await untilReady(page, placement)

    const closeFromMenu = async () => {
      await tab.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Close view', exact: true }).click()
    }
    await closeFromMenu()
    const confirm = page.getByRole('dialog', { name: /^Close Probe panel/ })
    await expect(confirm).toBeVisible()
    await expect(confirm.getByRole('checkbox', { name: 'Don’t ask again in this project' })).not.toBeChecked()
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toBeHidden()
    expect((await viewsOf(owner)).some((v) => v.placement === placement)).toBe(true)

    await closeFromMenu()
    await confirm.getByRole('button', { name: 'Close tab' }).click()
    await expect.poll(async () => (await viewsOf(owner)).some((v) => v.placement === placement)).toBe(false)
  } finally {
    await d.stop()
  }
})
