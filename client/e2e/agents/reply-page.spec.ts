// The Latest reply page when its backend restarts, and in another locale. A daemon of their own: a plugin opens at most
// 10 overlays a minute, and the other reply tests use most of that. As there, QA's test adapter runs the stand-in agent.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bundled')

let daemon: Daemon
let owner: Client
let project: ProjectId
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: [BUNDLED] })
  owner = await daemon.trusted()
  ctrlKeysEverywhere(daemon)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
  await owner.call('plugin.settings.grant', { plugin: 'test.agent', key: 'agent', value: STAND_IN })
  const staged = await owner.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.reply' } })
  await owner.call('plugin.approve', { stage: staged.stage, enableIn: project })
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})

/** A turn at the agent's prompt whose reply is `text`, then its Latest reply opened: the page's frame. */
async function openReply(page: import('@playwright/test').Page, terminal: TerminalId, title: string, text: string) {
  await page.goto(`${daemon.url}/p/${project}/t/${terminal}`)
  const row = page.getByRole('tab', { name: new RegExp(title) })
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.type(`reply ${text}`)
  await page.keyboard.press('Enter')
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  // Another test's reply may still be open: this one is the placement that comes with the press.
  const replies = page.locator('.vframe[data-placement]').filter({ has: page.locator('iframe[title*="Latest reply"]') })
  const before = new Set(await replies.evaluateAll((els) => els.map((e) => e.getAttribute('data-placement'))))
  await page.getByRole('tabpanel').hover()
  // Its button is clear of the terminal's last four lines, where an agent has its prompt and its messages.
  const button = (await page.getByRole('toolbar', { name: /Terminal actions for/ }).boundingBox())!
  const screen = (await page.getByRole('tabpanel').locator('.xterm-screen').boundingBox())!
  expect(screen.y + screen.height - (button.y + button.height)).toBeGreaterThan(50)
  await page.getByRole('toolbar', { name: /Terminal actions for/ }).getByRole('button', { name: 'Latest reply' }).click()
  let placement = ''
  await expect(async () => {
    const now = await replies.evaluateAll((els) => els.map((e) => e.getAttribute('data-placement')))
    placement = now.find((p) => p !== null && !before.has(p)) ?? ''
    expect(placement).not.toBe('')
  }).toPass({ timeout: 10_000 })
  const box = page.locator(`.vframe[data-placement="${placement}"]`)
  await expect(box).toBeVisible()
  return { box, v: viewFrame(page, Number(placement)) }
}

test('the backend restarting while a note is being written on an earlier reply: the note box and the reply stay', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'restarted', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'restarted', 'The **first** answer.')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('first', { timeout: 15_000 })
  await v.page.getByRole('button', { name: 'Notes', exact: true }).click()
  await v.page.getByRole('textbox', { name: /whole reply/i }).fill('About the first.')
  await v.page.getByRole('button', { name: /^Add/ }).click()
  await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  await page.locator('dialog.ovl').filter({ has: box }).getByRole('button', { name: /^Close/ }).click()
  await expect(box).toHaveCount(0)
  const again = await openReply(page, tab, 'restarted', 'The **second** answer.')
  const now = again.v.page.getByRole('article', { name: 'The reply' })
  await expect(now.locator('strong')).toHaveText('second', { timeout: 15_000 })
  await again.v.page.getByRole('button', { name: 'Show it' }).click()
  await expect(now.locator('strong')).toHaveText('first')
  // Mid-note on the earlier reply, the backend restarts and the page reconnects.
  await now.locator('p').first().click({ clickCount: 3 })
  await again.v.page.getByRole('button', { name: 'Note', exact: true }).click()
  await again.v.page.getByRole('textbox', { name: 'Your note' }).fill('Half a no')
  // Its one backend (not a project's) ends; the header says so while it restarts, and the page reconnects after.
  const pid = (await owner.call('plugin.status', { plugin: 'agentloft.reply' })).hosts[0]?.pid
  expect(pid).toBeGreaterThan(0)
  process.kill(pid!, 'SIGKILL')
  const why = page.locator('dialog.ovl').filter({ has: again.box }).locator('.why')
  await expect(why).toBeVisible({ timeout: 10_000 })
  await expect(why).toBeHidden({ timeout: 20_000 })
  await page.waitForTimeout(1000)
  await expect(again.v.page.getByRole('textbox', { name: 'Your note' })).toHaveValue('Half a no')
  await expect(now.locator('strong')).toHaveText('first')
  // The note, finished, goes on that earlier reply with the new backend; the page then reads it again, not the latest.
  await again.v.page.getByRole('textbox', { name: 'Your note' }).fill('Half a note, finished.')
  await page.keyboard.press('Enter')
  await expect(again.v.page.getByRole('button', { name: 'Notes 2' })).toBeVisible()
  await page.waitForTimeout(500)
  await expect(now.locator('strong')).toHaveText('first')
  await expect(again.v.page.getByRole('button', { name: 'Notes 2' })).toBeVisible()
  await page.locator('dialog.ovl').filter({ has: again.box }).getByRole('button', { name: /^Close/ }).click()
})

test.describe('in a German browser in Berlin', () => {
  test.use({ locale: 'de-DE', timezoneId: 'Europe/Berlin' })
  test('the notes on an earlier reply name its time as the page shows it', async ({ page }) => {
    const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'berlin', cols: 100, rows: 30 })).terminal
    const { box, v } = await openReply(page, tab, 'berlin', 'The **first** answer.')
    const reply = v.page.getByRole('article', { name: 'The reply' })
    await expect(reply.locator('strong')).toHaveText('first', { timeout: 15_000 })
    await v.page.getByRole('button', { name: 'Notes', exact: true }).click()
    await v.page.getByRole('textbox', { name: /whole reply/i }).fill('About the first.')
    await v.page.getByRole('button', { name: /^Add/ }).click()
    await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
    await page.locator('dialog.ovl').filter({ has: box }).getByRole('button', { name: /^Close/ }).click()
    await expect(box).toHaveCount(0)
    const again = await openReply(page, tab, 'berlin', 'The **second** answer.')
    const now = again.v.page.getByRole('article', { name: 'The reply' })
    await expect(now.locator('strong')).toHaveText('second', { timeout: 15_000 })
    await again.v.page.getByRole('button', { name: 'Show it' }).click()
    await expect(now.locator('strong')).toHaveText('first')
    // The page's own words for the time, 24-hour here, and the same in the text the picker shows.
    const when = (await again.v.page.locator('#when').textContent())!.match(/The reply of (\S+)/)![1]!
    expect(when).toMatch(/^\d{1,2}:\d\d(:\d\d)?$/)
    const head = page.locator('dialog.ovl').filter({ has: again.box })
    await head.getByRole('button', { name: 'Choose where to send' }).click()
    const pop = page.getByRole('dialog', { name: /Send to an agent/ })
    await expect(pop.getByRole('region', { name: 'The text from Latest reply' })).toContainText(`reply of ${when} `)
    await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
    await head.getByRole('button', { name: /^Close/ }).click()
  })
})
