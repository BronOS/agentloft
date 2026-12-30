// QA (qa-yuki) findings for Step 3.2, written blind from the design, the decisions and the mock-ups. Each test is red
// on the integration tip 9fdee03 and names the rule it checks. Run: `pnpm -C client e2e --project=chromium` with
// `qa-yuki` as a filter, e.g. `pnpm -C client exec playwright test e2e/qa-yuki.spec.ts --project=chromium`.

import AxeBuilder from '@axe-core/playwright'
import type { Client } from '@agentloft/sdk/client.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject } from './goals/layout-helpers.ts'

let daemon: Daemon
let owner: Client
test.beforeEach(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
})
test.afterEach(() => daemon?.stop())
test.use({ viewport: { width: 1440, height: 900 } })

const box = async (l: import('@playwright/test').Locator) => (await l.boundingBox())!

test('Q1: the left panel runs full height and the bottom panel starts to its right (brief; UX findings)', async ({ page }) => {
  const { project, tabs } = await freshProject(daemon, owner, 'geometry', 4)
  const move = (t: number, where: 'left' | 'bottom') =>
    owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t }, to: { kind: 'dock', where } })
  await move(tabs[1]!, 'left')
  await move(tabs[2]!, 'bottom')
  await signIn(page, daemon)
  const left = page.getByRole('complementary', { name: 'Left panel' })
  const bottom = page.getByRole('region', { name: 'Bottom panel' })
  await expect(left).toBeVisible()
  await expect(bottom).toBeVisible()
  const l = await box(left)
  const b = await box(bottom)
  // The bottom panel does not run under the left one…
  expect(b.x, 'the bottom panel starts at or right of the left panel\'s right edge').toBeGreaterThanOrEqual(l.x + l.width - 1)
  // …so the left one reaches down as far as the bottom one does.
  expect(l.y + l.height, 'the left panel reaches the bottom edge of the window area').toBeGreaterThanOrEqual(b.y + b.height - 1)
})

test('Q2: in a window under about 800 px wide, with programs in the side panels, the shown tab still gets the window', async ({ page }) => {
  // A Hyprland tile or a half-width window is this wide. Nothing in the design says the main area may collapse.
  const { project, tabs } = await freshProject(daemon, owner, 'narrow', 4)
  const move = (t: number, where: 'left' | 'right') =>
    owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t }, to: { kind: 'dock', where } })
  await move(tabs[1]!, 'left')
  await move(tabs[2]!, 'right')
  await page.setViewportSize({ width: 700, height: 600 })
  await signIn(page, daemon)
  const shown = page.getByRole('main')
  await expect(shown).toBeVisible()
  const b = await box(shown)
  expect(b.width, 'the shown tab is at least 60% of a 700 px window').toBeGreaterThanOrEqual(420)
})

test('Q3: no Mac wording on a Linux daemon and a non-Mac browser', async ({ page }) => {
  // The mock-ups are drawn on a Mac; the built text kept "Mac" in three places a person on Linux reads.
  await freshProject(daemon, owner, 'wording', 1)
  await signIn(page, daemon)
  const seen: Record<string, string> = {}
  await page.getByRole('banner').getByRole('button', { name: /^Project/ }).click()
  await page.getByRole('menuitem', { name: /Open a folder/ }).click()
  seen['Open a project'] = await page.getByRole('dialog').innerText()
  // Not Esc: with the folders listed by then, the first one closes only their list.
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Share' }).click()
  seen['Share'] = await page.getByRole('dialog').innerText()
  await page.keyboard.press('Escape')
  await page.goto(`${daemon.url}/settings/appearance`)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  seen['Settings › Appearance'] = await page.getByRole('main').innerText()
  const withMac = Object.entries(seen)
    .filter(([, text]) => /\bmac(os|s)?\b/i.test(text))
    .map(([where]) => where)
  expect(withMac, 'places that say Mac or macOS on Linux').toEqual([])
})

const axeRule = async (page: import('@playwright/test').Page, rule: string) =>
  (await new AxeBuilder({ page }).withRules([rule]).exclude('.xterm-screen').analyze()).violations.flatMap((v) =>
    v.nodes.map((n) => n.target.join(' ')),
  )

test('Q5: what is on the panels’ strips is a 24 px target (WCAG 2.2 AA, the bar a11y.spec.ts sets)', async ({ page }) => {
  const { project, tabs } = await freshProject(daemon, owner, 'targets', 3)
  const dock = (t: number, where: 'left' | 'bottom') =>
    owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t }, to: { kind: 'dock', where } })
  await dock(tabs[1]!, 'left')
  await dock(tabs[2]!, 'bottom')
  await signIn(page, daemon)
  await expect(page.getByRole('region', { name: 'Bottom panel' })).toBeVisible()
  const x = await box(page.getByRole('toolbar', { name: 'In the bottom panel' }).locator('.cx'))
  expect(Math.min(x.width, x.height), 'the ✕ of a thing at the bottom').toBeGreaterThanOrEqual(24)
  expect(await axeRule(page, 'target-size')).toEqual([])
})

test('Q6: the shortcut field in the entry dialog has the words it shows in its name (WCAG 2.5.3)', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/new-tab`)
  await page.getByRole('button', { name: 'Add entry' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(await axeRule(page, 'label-content-name-mismatch')).toEqual([])
})

test('Q7: the + menu says where an entry opens and which key it has (mock-up main.html?open=plus)', async ({ page }) => {
  await freshProject(daemon, owner, 'plusmenu', 1)
  await signIn(page, daemon)
  await page.getByRole('button', { name: 'New tab' }).click()
  const quick = page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: /Quick terminal/ })
  await expect(quick).toBeVisible()
  const text = await quick.innerText()
  expect(text, 'the row says it opens as an overlay').toMatch(/overlay/i)
  expect(text, "the row shows the entry's key").toMatch(/Ctrl\+`/)
})

test("Q8: the tab menu shows its commands' keys (mock-up main.html?open=split: Close ⌘W, New shell to the right ⇧⌘D)", async ({ page }) => {
  await freshProject(daemon, owner, 'menukeys', 2)
  await signIn(page, daemon)
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /t1/ }).click({ button: 'right' })
  const m = page.getByRole('menu').last()
  expect(await m.getByRole('menuitem', { name: 'Close' }).innerText(), 'Close shows its key').toMatch(/Ctrl\+/)
  await m.getByRole('menuitem', { name: /^Split/ }).click()
  const right = page.getByRole('menu').last().getByRole('menuitem', { name: 'New shell to the right' })
  expect(await right.innerText(), 'New shell to the right shows its key').toMatch(/Ctrl\+(Alt\+)?Shift\+D/)
})

test('Q9: in a 700 px window with programs in all three panels, the shown tab keeps a usable height (left over from F2)', async ({
  page,
}) => {
  // The narrow layout once stacked the panels under the tab, which left it about 84 px at 700×800, three terminal rows.
  // Now the panels make room for it (ADR 0054).
  const { project, tabs } = await freshProject(daemon, owner, 'stacked', 4)
  const move = (t: number, where: 'left' | 'bottom' | 'right') =>
    owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t }, to: { kind: 'dock', where } })
  await move(tabs[1]!, 'left')
  await move(tabs[2]!, 'bottom')
  await move(tabs[3]!, 'right')
  await page.setViewportSize({ width: 700, height: 800 })
  await signIn(page, daemon)
  const shown = page.getByRole('main')
  await expect(shown).toBeVisible()
  const b = await box(shown)
  expect(b.height, 'the shown tab is at least a quarter of an 800 px window').toBeGreaterThanOrEqual(200)
})
