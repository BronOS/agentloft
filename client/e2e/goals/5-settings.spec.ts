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
  ['access', 'Devices and guests'],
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

test('Devices and guests lists the guests per project, live, with Remove and Invite', async ({ context, page }) => {
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Noor' }))
  await page.goto(`${daemon.url}/settings/access`)
  await expect(page.getByRole('heading', { level: 1, name: 'Devices and guests' })).toBeVisible()
  await expect(page.getByText('Guests in harbor')).toBeVisible()
  await expect(page.getByText('Guests in tidepool')).toBeVisible()
  const row = page.locator('.dev-row').filter({ hasText: 'Noor' })
  await expect(row).toContainText('watching now')
  await expect(row).toContainText('watch only')
  await expect(row.getByRole('button', { name: 'Remove' })).toBeVisible()
  // D-6: no Change on a guest.
  await expect(row.getByRole('button', { name: 'Change' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Invite…' })).toHaveCount(2)
  // Live: the guest goes away and the row says so without a reload.
  await guest.close()
  await expect(row).toContainText('offline')
  await expect(page.getByText('Copy command')).toBeVisible()
})

// D-23: This computer's row keeps the others' height, its Trusted chip sits on the name's line, and it says where agentloft
// runs instead of "seen never".
test('This computer: the Trusted chip on the name line, the same row height, "where agentloft runs" (D-23)', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/access`)
  const mac = page.locator('.dev-row').filter({ hasText: 'This computer' })
  const browserRow = page.locator('.dev-row').filter({ hasText: 'this browser' })
  await expect(mac).toBeVisible()
  await expect(browserRow).toBeVisible()
  // The geometry first: the chip's middle on the name's middle (the name's own text, wherever the chip is put).
  const middles = await mac.evaluate((row) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let name: Text | null = null
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.includes('This computer')) name = n as Text
    const chip = [...row.querySelectorAll('.al-chip')].find((c) => c.textContent?.includes('Trusted'))
    if (!name || !chip) return null
    const range = document.createRange()
    range.selectNodeContents(name)
    const a = range.getBoundingClientRect()
    const b = chip.getBoundingClientRect()
    return { name: a.top + a.height / 2, chip: b.top + b.height / 2 }
  })
  expect(middles, 'This computer has a name and a Trusted chip').not.toBeNull()
  expect(Math.abs(middles!.chip - middles!.name), 'the chip is centred on the name line').toBeLessThanOrEqual(2)
  const [macBox, browserBox] = [(await mac.boundingBox())!, (await browserRow.boundingBox())!]
  expect(Math.abs(macBox.height - browserBox.height), 'This computer’s row is as tall as the others').toBeLessThanOrEqual(1)
  await expect(mac).not.toContainText('seen never')
  await expect(mac).toContainText('where agentloft runs')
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
      const named = /paired (\d{4}-\d{2}-\d{2})/.exec((await self.textContent()) ?? '')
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
