import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(3)
})
test.afterAll(() => daemon?.stop())

async function axe(page: Page) {
  // The terminal's grid is xterm's own drawing, not our markup.
  const found = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('.xterm-screen')
    .analyze()
  return found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} scheme`, () => {
    test.use({ colorScheme: scheme })

    test('main, settings and invite pages', async ({ page }) => {
      await signIn(page, daemon)
      await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
      expect(await axe(page)).toEqual([])
      for (const section of ['appearance', 'keyboard', 'new-tab', 'access', 'projects']) {
        await page.goto(`${daemon.url}/settings/${section}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        expect(await axe(page), section).toEqual([])
      }
      await page.goto(`${daemon.url}/settings/access`)
      await page.getByRole('button', { name: 'Invite…' }).first().click()
      await expect(page.getByRole('dialog')).toBeVisible()
      expect(await axe(page), 'invite').toEqual([])
    })

    test('guest page', async ({ context }) => {
      const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
      await expect(guest.getByRole('main').locator('.xterm')).toBeVisible()
      expect(await axe(guest)).toEqual([])
    })
  })
}
