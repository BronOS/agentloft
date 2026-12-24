// Goal 5: the settings pages show the projects and the guest list, built to the settings mock-up as mapped, and axe
// finds nothing on any of them in either scheme.

import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from '../fixture.ts'
import { joinAsGuest, signIn } from '../pages.ts'
import { expect, sync, test } from './helpers.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

async function axe(page: Page) {
  const found = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('.xterm-screen')
    .analyze()
  return found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}

const SECTIONS = [
  ['general', 'General'],
  ['appearance', 'Appearance'],
  ['keyboard', 'Keyboard'],
  ['new-tab', 'New tab menu'],
  ['network', 'Network'],
  ['access', 'Access'],
  ['projects', 'Projects'],
] as const

test('Projects lists every project with its name, folder, colour and Remove', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/projects`)
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  const projects = (await sync(await daemon.owner())).projects
  expect(projects.length).toBeGreaterThanOrEqual(2)
  for (const p of projects) {
    await expect(page.getByRole('textbox').and(page.locator(`[value="${p.name}"]`))).toBeVisible()
    await expect(page.getByText(p.folder!, { exact: true })).toBeVisible()
  }
  await expect(page.getByRole('button', { name: 'Remove' })).toHaveCount(projects.length)
})

test('Access lists the guests of this project, and of any other with some, live, with Remove and Invite', async ({ context, page }) => {
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Noor' }))
  await page.goto(`${daemon.url}/settings/access`)
  await expect(page.getByRole('heading', { level: 1, name: 'Access' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Guests of harbor' })).toBeVisible()
  // A project with nobody to remove, and not this window's, is not listed.
  await expect(page.getByRole('region', { name: /^Guests of/ })).toHaveCount(1)
  const row = page.locator('.dev-row').filter({ hasText: 'Noor' })
  await expect(row).toContainText('watching now')
  await expect(row).toContainText('watch only')
  await expect(row.getByRole('button', { name: 'Remove' })).toBeVisible()
  // D-6: no Change on a guest.
  await expect(row.getByRole('button', { name: 'Change' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Invite a guest…' })).toHaveCount(1)
  // Live: the guest goes away and the row says so without a reload.
  await guest.close()
  await expect(row).toContainText('offline')
})

// D-23: the daemon's own computer keeps the others' row height, and says it is always allowed instead of "seen never".
test('the daemon’s own computer: the same row height, always allowed, called by its name (D-23)', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/access`)
  const { computer } = await (await daemon.owner()).call('network.get', {})
  const own = page.locator('.dev-row').filter({ hasText: 'Always allowed' })
  const browserRow = page.locator('.dev-row').filter({ hasText: 'this browser' })
  await expect(own).toContainText(new RegExp(`${computer} itself`, 'i'))
  await expect(browserRow).toBeVisible()
  const [ownBox, browserBox] = [(await own.boundingBox())!, (await browserRow.boundingBox())!]
  expect(Math.abs(ownBox.height - browserBox.height)).toBeLessThanOrEqual(1)
  await expect(own).not.toContainText('never')
  await expect(own.getByRole('button')).toHaveCount(0)
})

// A paired browser's name carries the day it was paired. Next to it the page shows times in the browser's own zone;
// the name is the daemon's UTC day, so in the evening (west of UTC) or the morning (east) it reads a day off.
for (const timezoneId of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
  test.describe(`in ${timezoneId}`, () => {
    test.use({ timezoneId })
    test('a paired browser is named with the day it was paired, as this browser counts days', async ({ page }) => {
      await signIn(page, daemon)
      await page.goto(`${daemon.url}/settings/access`)
      const self = page.locator('.dev-row').filter({ hasText: 'this browser' })
      const named = /allowed (\d{4}-\d{2}-\d{2})/.exec((await self.textContent()) ?? '')
      test.skip(!named, 'the device name carries no date')
      const today = new Date().toLocaleDateString('en-CA', { timeZone: timezoneId })
      expect(named![1]).toBe(today)
    })
  })
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} scheme`, () => {
    test.use({ colorScheme: scheme })
    test('axe finds nothing on any settings page, with a guest in the list', async ({ context, page }) => {
      await signIn(page, daemon)
      const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: `Axe ${scheme}` }))
      for (const [section, heading] of SECTIONS) {
        await page.goto(`${daemon.url}/settings/${section}`)
        await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
        if (section === 'access') await expect(page.getByText(`Axe ${scheme}`)).toBeVisible()
        expect(await axe(page), section).toEqual([])
      }
      await guest.close()
    })
  })
}
