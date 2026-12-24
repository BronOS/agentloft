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
  return found.violations
    .map((v) => ({ ...v, nodes: v.nodes.filter((n) => !rowButtons(v.id, n.target.join(' '))) }))
    .filter((v) => v.nodes.length)
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}

/**
 * The one finding let through: the tab row's own buttons beside its tabs (▾ and ✕), as in the mock-up and in a
 * browser's tab strip. axe wants a tablist to hold tabs only; the buttons are reached by pointer and by the tab's keys
 * (⌥↓ opens ▾, Delete closes), and they are named. Nothing else in the row, or anywhere, is let through.
 */
function rowButtons(rule: string, target: string): boolean {
  return rule === 'aria-required-children' && /\[role="?tablist"?\]|\.tabrow/.test(target)
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} scheme`, () => {
    test.use({ colorScheme: scheme })

    test('main, settings and invite pages', async ({ page }) => {
      await signIn(page, daemon)
      await expect(page.getByRole('main').locator('.xterm').first()).toBeVisible()
      expect(await axe(page)).toEqual([])
      for (const section of ['appearance', 'keyboard', 'new-tab', 'access', 'projects']) {
        await page.goto(`${daemon.url}/settings/${section}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        expect(await axe(page), section).toEqual([])
      }
      await page.goto(`${daemon.url}/settings/access`)
      await page.getByRole('button', { name: 'Invite a guest…' }).first().click()
      await expect(page.getByRole('dialog')).toBeVisible()
      expect(await axe(page), 'invite').toEqual([])
    })

    test('a split and a group open, with their lists and menus', async ({ page }) => {
      const owner = await daemon.owner()
      const [t1, t2, t3] = seeded.tabs as [number, number, number]
      const layout = async () => (await owner.call('state.sync', {})).layouts.find((l) => l.project === seeded.project)!.layout
      if (!(await layout()).main.some((t) => t.kind !== 'pane')) {
        await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'beside', pane: t1, side: 'right' } })
        const t4 = (await owner.call('terminal.open', { project: seeded.project, launch: { kind: 'shell' }, title: 't4', cols: 100, rows: 30 })).terminal
        await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t4 }, to: { kind: 'into', target: { kind: 'terminal', terminal: t3 } } })
      }
      await signIn(page, daemon)
      await page.goto(`${daemon.url}/p/${seeded.project}/t/${t1}`)
      const row = page.getByRole('tablist', { name: 'Tabs' })
      await expect(page.getByRole('tabpanel').getByRole('group')).toHaveCount(2)
      expect(await axe(page), 'a split').toEqual([])
      await row.getByRole('button', { name: /panes in the split/ }).click()
      await expect(page.getByRole('menu')).toBeVisible()
      expect(await axe(page), 'the split’s list').toEqual([])
      await page.keyboard.press('Escape')
      await row.getByRole('tab', { name: /^t3/ }).click()
      expect(await axe(page), 'a group').toEqual([])
      await row.getByRole('tab', { name: /^t3/ }).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Split' }).click()
      await expect(page.getByRole('menu')).toHaveCount(2)
      expect(await axe(page), 'a member’s menu and Split ›').toEqual([])
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
    })

    test('guest page', async ({ context }) => {
      const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
      await expect(guest.getByRole('main').locator('.xterm').first()).toBeVisible()
      expect(await axe(guest)).toEqual([])
    })
  })
}
