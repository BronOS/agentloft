// The bundled Latest reply plugin over a running agent: QA's test adapter runs the stand-in agent, whose turn ends
// with its reply in the stop hook. Once the agent has answered, the terminal's hover button opens the plugin's page,
// which draws that reply from its Markdown.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const HEARTH = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'theme', 'themes.json'), 'utf8')) as {
  themes: Record<string, { dark: { bg: string } }>
}).themes.hearth!
const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bundled')

let daemon: Daemon
let owner: Client
let project: ProjectId
let agent: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: [BUNDLED] })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
  await owner.call('plugin.settings.grant', { plugin: 'test.agent', key: 'agent', value: STAND_IN })
  const staged = await owner.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.reply' } })
  await owner.call('plugin.approve', { stage: staged.stage, enableIn: project })
  agent = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'rate limiter', cols: 100, rows: 30 })).terminal
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})

test('after a turn, the terminal’s Latest reply button shows the agent’s reply drawn from its Markdown', async ({ page }) => {
  await page.goto(`${daemon.url}/p/${project}/t/${agent}`)
  const row = page.getByRole('tab', { name: /rate limiter/ })
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  // A turn typed at the agent's own prompt: the stand-in answers the text after `reply`.
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.type('reply The limiter is **fixed** in `bucket.rs`.')
  await page.keyboard.press('Enter')
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })

  await page.getByRole('tabpanel').hover()
  await page.getByRole('toolbar', { name: /Terminal actions for/ }).getByRole('button', { name: 'Latest reply' }).click()
  const box = page.locator('.vframe[data-placement]').filter({ has: page.locator('iframe[title*="Latest reply"]') }).first()
  await expect(box).toBeVisible()
  const v = viewFrame(page, Number(await box.getAttribute('data-placement')))
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('fixed', { timeout: 15_000 })
  await expect(reply.locator('code')).toHaveText('bucket.rs')
  await expect(v.page.getByRole('button', { name: 'Copy as Markdown' })).toBeEnabled()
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

test('in dark the reply page is dark, and Copy says it copied', async ({ page }) => {
  await owner.call('settings.set', { key: 'scheme', value: 'dark' })
  try {
    const { v } = await openReply(page, agent, 'rate limiter', 'Dark **too**.')
    await expect(v.page.getByRole('article', { name: 'The reply' }).locator('strong')).toHaveText('too', { timeout: 15_000 })
    // The theme's own dark background, painted by the page: an unset colour leaves the body transparent, and the
    // browser puts a light backdrop under a frame whose page has no scheme of its own.
    const { bg, token } = await v.page.locator('body').evaluate((b) => ({
      bg: getComputedStyle(b).backgroundColor,
      token: getComputedStyle(document.documentElement).getPropertyValue('--al-bg').trim(),
    }))
    expect(token).toBe(HEARTH.dark.bg)
    expect(bg).toMatch(/^rgb\(/)
    const [r, g, b] = (bg.match(/\d+/g) ?? []).map(Number)
    expect((r! + g! + b!) / 3).toBeLessThan(80)
    await v.page.getByRole('button', { name: 'Copy as Markdown' }).click()
    await expect(v.page.getByRole('button', { name: 'Copied' })).toBeVisible()
    await expect(v.page.getByRole('button', { name: 'Copy as Markdown' })).toBeVisible({ timeout: 5000 })
  } finally {
    await owner.call('settings.set', { key: 'scheme', value: 'light' })
  }
})

test('closing an agent’s tab keeps its open Latest reply, which sends its notes to an agent the person picks', async ({ page }) => {
  const other = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'webhooks', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, other, 'webhooks', 'Closing **soon**.')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('soon', { timeout: 15_000 })
  // The tab closes under the open reply: the reply and its notes stay, and Send asks where to.
  await owner.call('terminal.close', { terminal: other })
  await expect(page.getByRole('tab', { name: /webhooks/ })).toHaveCount(0)
  const ovl = page.locator('dialog.ovl').filter({ has: box })
  await expect(ovl.getByRole('button', { name: 'Send to…' })).toBeVisible({ timeout: 10_000 })
  await expect(reply.locator('strong')).toHaveText('soon')
  await v.page.getByRole('button', { name: 'Notes', exact: true }).click()
  await v.page.getByRole('textbox', { name: /whole reply/i }).fill('Still mine.')
  await v.page.getByRole('button', { name: /^Add/ }).click()
  await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  await ovl.getByRole('button', { name: 'Send to…' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('radio', { checked: true })).toHaveCount(0)
  // The notes go pasted, then a line typed as the person's own request, which the popover shows as it is.
  await expect(pop.getByLabel('Typed after the text')).toHaveText('These are my notes on the reply above; please address each one.')
  await expect(pop.getByRole('region', { name: 'The text from Latest reply' })).toContainText('1. (whole reply)')
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await ovl.getByRole('button', { name: /^Close/ }).click()
  await expect(box).toHaveCount(0)
})

test('Annotate: a note on a passage goes with the frame header’s Send to the tab, which closes the overlay and shows the tab', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'annotated', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'annotated', 'Tighten the **bucket** refill.')
  const placement = await box.getAttribute('data-placement')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('bucket', { timeout: 15_000 })
  await reply.locator('p').first().click({ clickCount: 3 })
  await v.page.getByRole('button', { name: 'Note', exact: true }).click()
  await v.page.getByRole('textbox', { name: 'Your note' }).fill('Use a smaller refill.')
  await page.keyboard.press('Enter')
  await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  // The header with the view's Send to is the overlay's, around the frame; beside it, the line a press types, whole.
  const head = page.locator('dialog.ovl').filter({ has: box })
  const line = 'These are my notes on the reply above; please address each one.'
  const caption = head.getByRole('note', { name: 'The line Send to types after the text' })
  const send = head.getByRole('button', { name: 'Send to annotated' })
  // Whole and never cut, in at most two lines, beside the button and not under it: wide, and in a narrow window.
  const whole = async () => {
    await expect(caption).toHaveText(`Sends with: “${line}”`)
    await expect(caption).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: test.info().outputPath(`caption-${page.viewportSize()!.width}.png`) })
    const fit = await caption.evaluate((el) => {
      const r = document.createRange()
      r.selectNodeContents(el)
      const lines = new Set([...r.getClientRects()].map((x) => Math.round(x.top)))
      const at = el.getBoundingClientRect()
      const header = el.closest('.fh')!.getBoundingClientRect()
      return { lines: lines.size, inHeader: at.top >= header.top - 0.5 && at.bottom <= header.bottom + 0.5, over: el.scrollWidth > el.clientWidth + 1 }
    })
    expect(fit.lines).toBeLessThanOrEqual(2)
    expect({ inHeader: fit.inHeader, over: fit.over }).toEqual({ inHeader: true, over: false })
    const [c, b] = [(await caption.boundingBox())!, (await send.boundingBox())!]
    expect(c.x + c.width).toBeLessThanOrEqual(b.x)
    // The button still says where it sends, and the header's close is still there.
    expect(b.width).toBeGreaterThan(110)
    await expect(head.getByRole('button', { name: /^Close/ })).toBeInViewport({ ratio: 1 })
  }
  await whole()
  const wide = page.viewportSize()!
  await page.setViewportSize({ width: 560, height: wide.height })
  await whole()
  await page.setViewportSize(wide)
  await send.click()
  await expect(page.getByText('Delivered to annotated')).toBeVisible({ timeout: 15_000 })
  // The line shown beside the button is what was typed after the text.
  await expect(page.getByRole('main').locator('.xterm-rows')).toContainText('please address each one.', { timeout: 10_000 })
  // The overlay's view is closed, not sent out of sight, and the target tab is the one shown.
  await expect(box).toHaveCount(0, { timeout: 10_000 })
  await expect(page.getByRole('tab', { name: /annotated/ })).toHaveAttribute('aria-selected', 'true')
  // Gone from the project's overlays, not kept there out of sight: the next press opens it afresh.
  const overlays = async () =>
    (await owner.call('state.sync', {})).layouts.find((l) => l.project === project)?.layout.overlays.filter((o) => 'placement' in o && String(o.placement) === placement)
      .length
  await expect.poll(overlays, { timeout: 10_000 }).toBe(0)
})

test('the overlay is titled with the tab’s name and the agent, not the plugin’s words twice', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'titled', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'titled', 'A **title**.')
  await expect(v.page.getByRole('article', { name: 'The reply' }).locator('strong')).toHaveText('title', { timeout: 15_000 })
  // The page fits its frame across: the closed notes drawer adds no sideways scroll.
  const across = () => v.page.locator('body').evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
  const [wide, frame] = await across()
  expect(wide).toBeLessThanOrEqual(frame!)
  const ovl = page.locator('dialog.ovl').filter({ has: box })
  await expect(ovl.locator('.vh').first()).toContainText('titled')
  await expect(ovl.locator('.vh').first()).not.toContainText('Latest reply:')
  await ovl.getByRole('button', { name: /^Close/ }).click()
})

test('a note added leaves the focus where the person put it: not on the reply', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'focused', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'focused', 'Keep the **focus**.')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('focus', { timeout: 15_000 })
  await reply.locator('p').first().click({ clickCount: 3 })
  await v.page.getByRole('button', { name: 'Note', exact: true }).click()
  await v.page.getByRole('textbox', { name: 'Your note' }).fill('Mine.')
  await page.keyboard.press('Enter')
  await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  expect(await v.page.locator('body').evaluate(() => document.activeElement?.id ?? '')).not.toBe('reply')
  await page.locator('dialog.ovl').filter({ has: box }).getByRole('button', { name: /^Close/ }).click()
})

test('a newer reply while the overlay is up: the page follows it, but not while a note is being written', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'following', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'following', 'The **one**.')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('one', { timeout: 15_000 })
  // Turns typed from another window, so the overlay stays up here; one is over once the daemon told it busy, then
  // waiting.
  await owner.call('terminal.attach', { terminal: tab, cols: 100, rows: 30 })
  const turn = async (text: string) => {
    const seen: string[] = []
    const off = owner.on('terminal.changed', (t) => {
      if (t.terminal === tab && t.agent) seen.push(t.agent.status)
    })
    await owner.call('terminal.input', { terminal: tab, data: `reply ${text}\r` })
    await expect.poll(() => seen.includes('busy') && seen.lastIndexOf('waiting') > seen.indexOf('busy'), { timeout: 15_000 }).toBe(true)
    off()
  }
  await turn('The **two**.')
  await expect(reply.locator('strong')).toHaveText('two', { timeout: 15_000 })
  // Mid-note on a passage: the page stays where it is until the note box closes.
  await reply.locator('p').first().click({ clickCount: 3 })
  await v.page.getByRole('button', { name: 'Note', exact: true }).click()
  await v.page.getByRole('textbox', { name: 'Your note' }).fill('Half a no')
  await turn('The **three**.')
  await expect(reply.locator('strong')).toHaveText('two')
  await expect(v.page.getByRole('textbox', { name: 'Your note' })).toHaveValue('Half a no')
  await v.page.getByRole('group', { name: 'New note' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(reply.locator('strong')).toHaveText('three', { timeout: 10_000 })
  // Mid-note on the whole reply, too: until that text is added or cleared.
  await v.page.getByRole('button', { name: 'Notes', exact: true }).click()
  await v.page.getByRole('textbox', { name: /whole reply/i }).fill('Half')
  await turn('The **four**.')
  await expect(reply.locator('strong')).toHaveText('three')
  await v.page.getByRole('textbox', { name: /whole reply/i }).fill('')
  await expect(reply.locator('strong')).toHaveText('four', { timeout: 10_000 })
  await page.locator('dialog.ovl').filter({ has: box }).getByRole('button', { name: /^Close/ }).click()
})

test('notes left on an earlier reply: the latest is shown, a line says how many wait, and Show it goes back to them', async ({ page }) => {
  const tab = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'earlier', cols: 100, rows: 30 })).terminal
  const { box, v } = await openReply(page, tab, 'earlier', 'The **first** answer.')
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('first', { timeout: 15_000 })
  await v.page.getByRole('button', { name: 'Notes', exact: true }).click()
  await v.page.getByRole('textbox', { name: /whole reply/i }).fill('About the first.')
  await v.page.getByRole('button', { name: /^Add/ }).click()
  await expect(v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  await page.locator('dialog.ovl').filter({ has: box }).getByRole('button', { name: /^Close/ }).click()
  await expect(box).toHaveCount(0)
  // Another turn, then the reply opened again: the newest is shown, with the way back to the notes.
  const again = await openReply(page, tab, 'earlier', 'The **second** answer.')
  const now = again.v.page.getByRole('article', { name: 'The reply' })
  await expect(now.locator('strong')).toHaveText('second', { timeout: 15_000 })
  await expect(again.v.page.getByText(/^1 unsent note on the reply of /)).toBeVisible()
  await again.v.page.getByRole('button', { name: 'Show it' }).click()
  await expect(now.locator('strong')).toHaveText('first')
  await expect(again.v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  await again.v.page.getByRole('button', { name: 'Show the latest' }).click()
  await expect(now.locator('strong')).toHaveText('second')
  await page.locator('dialog.ovl').filter({ has: again.box }).getByRole('button', { name: /^Close/ }).click()
})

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
  // Once the note box closes, the page reads the same earlier reply again, not the latest.
  await again.v.page.getByRole('group', { name: 'New note' }).getByRole('button', { name: 'Cancel' }).click()
  await page.waitForTimeout(500)
  await expect(now.locator('strong')).toHaveText('first')
  await expect(again.v.page.getByRole('button', { name: 'Notes 1' })).toBeVisible()
  await page.locator('dialog.ovl').filter({ has: again.box }).getByRole('button', { name: /^Close/ }).click()
})
