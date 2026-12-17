import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())

test('a command is shown quoted as a shell needs it: in the tab’s tooltip and in Run again', async ({ page }) => {
  const owner = await daemon.owner()
  const { terminal } = await owner.call('terminal.open', {
    project: seeded.project,
    launch: { kind: 'command', argv: ['sh', '-c', 'echo hi; sleep 600'] },
    title: 'quoted',
    cols: 100,
    rows: 30,
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${terminal}`)
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /./ }).last()).toHaveAttribute('title', /· sh -c 'echo hi; sleep 600'\./)
  // A restart stops it; the notice says what Run again starts.
  await daemon.restart()
  await expect(page.getByText("Run again starts sh -c 'echo hi; sleep 600' in this tab.")).toBeVisible({ timeout: 15_000 })
})

test("a removed guest's browser tab no longer names the tab or the project", async ({ context }) => {
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Dana' }))
  await expect(guest).toHaveTitle(/harbor/)
  const owner = await daemon.owner()
  const id = (await owner.call('state.sync', {})).access!.guests.find((g) => g.name === 'Dana')!.id
  await owner.call('access.removeGuest', { guest: id })
  await expect(guest.getByRole('heading', { name: 'Your access has ended' })).toBeVisible()
  await expect(guest).toHaveTitle('agentloft')
})

test('Settings goes back to the project it was opened from', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.other}`)
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const back = page.getByRole('button', { name: 'Back to tidepool' })
  await expect(back).toBeVisible()
  await back.click()
  await expect(page).toHaveURL(new RegExp(`/p/${seeded.other}`))
  // Esc too.
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(new RegExp(`/p/${seeded.other}`))
})
