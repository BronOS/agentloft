// One mail in its view (bundled/agentloft.gmail), against Google's stand-in: opened by a press handed on from another plugin as
// Inbox does it, in an overlay and in a tab. The mail is written by strangers: what it may do is watched in the browser and at the
// servers its pictures are on. The notes are core's (view-notes.spec.ts); here they are on a real page.

import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import AxeBuilder from '@axe-core/playwright'
import type { BrowserContext, Frame, Page } from '@playwright/test'
import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { CLIENT, GMAIL, googleDaemon, type GoogleDaemon } from './google.ts'
import { approveBundled, selectText, standInLog, standInSessions } from './goals/agent-helpers.ts'
import { said } from './goals/files-helpers.ts'
import { expect, test } from './goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove, probe, ROOT, signInTrusted, untilHosts } from './goals/plugin-helpers.ts'
import { ATTACHMENTS, FORWARDED, hostile, NEWSLETTER, PLAIN, SEVERAL, TALL, thread, WIDE } from './mails.ts'

// No pictures in a trace on a Mac, as in playwright.config.ts, which this replaces.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false, screenshots: process.platform !== 'darwin' } })
test.describe.configure({ timeout: 120_000 })

const INBOX = 'test.inbox' as PluginId
let g: GoogleDaemon
let client: Client
const mails = () => ({ threads: [PLAIN, NEWSLETTER, SEVERAL, FORWARDED, WIDE, TALL, hostile(g.pictures.inside)], attachments: ATTACHMENTS })
/** The newest message's, as in the list. */
const SPRING = 'Re: Prices for the spring list'
let signedInYet = false
let inbox: Awaited<ReturnType<typeof linkAndApprove>> | null = null

test.beforeAll(async () => {
  g = await googleDaemon({ also: ['agentloft.claude', 'agentloft.codex'] })
  ctrlKeysEverywhere(g.daemon)
  client = await g.daemon.trusted()
})
test.afterAll(async () => {
  await g?.stop()
})

const list = (page: Page) => page.locator('.vframe:not([hidden]) iframe[title$="a view from Test inbox"]').contentFrame()
const mail = (page: Page) => page.locator('.vframe:not([hidden]) iframe[title$="a view from Gmail"]').contentFrame()
const over = (page: Page) => page.locator('dialog.ovl[open]')
const notes = (page: Page) => page.getByRole('complementary', { name: 'Notes' })
const send = (page: Page) => page.getByRole('button', { name: 'Send to a new Claude Code tab', exact: true })
const addNote = (page: Page) => page.getByRole('group', { name: 'Selected text' }).getByRole('button', { name: /^Add note/ })
const header = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function frameOf(page: Page): Promise<Frame> {
  await expect(mail(page).locator('.body').last()).not.toBeEmpty()
  return (await (await mail(page).locator('html').elementHandle())!.ownerFrame())!
}

/** A picture in light and in dark, for a person to look at. */
async function shots(page: Page, name: string) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(mail(page).locator('html')).toHaveAttribute('data-scheme', colorScheme)
    await page.screenshot({ path: test.info().outputPath(`${name}-${colorScheme}.png`) })
  }
  await page.emulateMedia({ colorScheme: null })
}

type At = { project: ProjectId; web: string[] }
let n = 0
/** A project with the made-up inbox beside, signed in at the stand-in, and its list read. `web`: what the browser asked elsewhere. */
async function start(context: BrowserContext, page: Page): Promise<At> {
  g.gmail(mails())
  await g.browse(context)
  const web: string[] = []
  context.on('request', (r) => {
    const url = new URL(r.url())
    if (/^https?:$/.test(url.protocol) && url.host !== new URL(g.daemon.url).host) web.push(r.url())
  })
  const { project } = await freshProject(g.daemon, client, `mail${++n}`, 1)
  if (!inbox) {
    await approveBundled(g.daemon, [project])
    const { stage } = await client.call('plugin.stage', { source: { kind: 'bundled', id: GMAIL } })
    await client.call('plugin.approve', { stage, enableIn: project })
    await client.call('plugin.settings.set', { plugin: GMAIL, key: 'clientId', value: CLIENT.id })
    await client.call('plugin.settings.set', { plugin: GMAIL, key: 'clientSecret', value: CLIENT.secret })
    await client.call('plugin.settings.set', { plugin: GMAIL, key: 'minutes', value: 1 })
    const dir = join(g.daemon.home, 'plugins', INBOX)
    cpSync(join(ROOT, 'testkit', 'inbox-feed', 'plugin'), dir, { recursive: true })
    inbox = await linkAndApprove(g.daemon, dir, [project])
  } else {
    for (const plugin of ['agentloft.claude' as PluginId, 'agentloft.codex' as PluginId, GMAIL, INBOX]) await client.call('plugin.enable', { plugin, project, on: true })
  }
  await untilHosts(client, GMAIL, (hosts) => hosts.some((h) => h.state === 'ready'), 'Gmail’s backend is up')
  await page.setViewportSize({ width: 1280, height: 860 })
  await signInTrusted(context, page, g.daemon)
  await page.goto(`${g.daemon.url}/p/${project}`)
  await expect.poll(async () => (await probe(client, project, [], { name: 'qa-inbox' }).catch(() => ({ ok: false }))).ok).toBe(true)
  await topTab(page, 'Test inbox').click()
  await expect(list(page).getByRole('button', { name: 'Sign in' })).toBeVisible()
  return { project, web }
}
/** Reads the list until it has this mail. */
async function listed(page: Page, title: string) {
  await expect(async () => {
    await list(page).getByRole('button', { name: 'Read the list' }).click()
    await expect(list(page).getByText(title).first()).toBeVisible({ timeout: 800 })
  }).toPass({ timeout: 40_000 })
}
async function signedIn(context: BrowserContext, page: Page) {
  const at = await start(context, page)
  if (!signedInYet) {
    const opened = context.waitForEvent('page')
    await list(page).getByRole('button', { name: 'Sign in' }).click()
    const popup = await opened
    await popup.getByRole('link', { name: 'Continue' }).click()
    await popup.waitForURL(/127\.0\.0\.1/)
    await popup.close()
    signedInYet = true
    at.web.length = 0
  }
  await listed(page, SPRING)
  return at
}
async function open(page: Page, title: string, where: 'overlay' | 'tab' = 'overlay') {
  await list(page).getByRole('button', { name: where === 'tab' ? `Open ${title} in a tab` : `Open ${title}`, exact: true }).click()
  if (where === 'overlay') await expect(over(page)).toBeVisible()
  return frameOf(page)
}
const got = () => {
  const session = standInSessions(g.daemon).at(-1)
  return session === undefined ? [] : standInLog(g.daemon, session, 'paste.log').flatMap((l) => ('paste' in l ? [String(l.paste).trimEnd()] : []))
}

test('a mail in an overlay: what it says, a note on its words and a comment on the whole go to a new Claude tab', async ({ context, page }) => {
  await signedIn(context, page)
  const f = await open(page, 'The deploy is off until Monday')
  await expect(over(page)).toContainText('Anna Berg')
  await expect(mail(page).getByRole('heading', { level: 1 })).toHaveText('The deploy is off until Monday')
  await expect(mail(page).getByRole('list', { name: 'Attached' }).getByRole('listitem')).toHaveText(['run-812.log47 KB', 'Retry plan.pdf1.3 MB'])
  await expect(mail(page).getByText('Is the deploy still on for today?')).toBeHidden()
  await shots(page, '1-plain')
  const { violations } = await new AxeBuilder({ page }).include('.ovl').analyze()
  expect(violations).toEqual([])

  await selectText(page, f, 'the retry of the payments')
  await addNote(page).click()
  await page.getByRole('group', { name: 'New note' }).getByRole('textbox').fill('Is it in master?')
  await page.keyboard.press('Enter')
  await expect(mail(page).locator('.al-note-numbers button')).toHaveText(['1'])
  // The number stands beside the text, not on it.
  const [mark, text] = await Promise.all([mail(page).locator('.al-note-numbers button').boundingBox(), mail(page).locator('.body').boundingBox()])
  expect(mark!.x + mark!.width).toBeLessThanOrEqual(text!.x)
  await notes(page).getByRole('textbox', { name: 'On the whole mail' }).fill('Draft an answer')
  await shots(page, '2-notes')
  await send(page).click()
  await expect(over(page)).toHaveCount(0)
  await expect(said(page)).toContainText(/Your notes (are with|wait for) the new Claude Code tab/)
  await expect.poll(got).toHaveLength(1)
  const [, inside, after] = got()[0]!.split(/^===== The item (?:begins|ends) \d+ =====$/m)
  expect(inside).toContain('Kind: mail, from the plugin Gmail\nTitle: The deploy is off until Monday\n')
  expect(inside).toContain('From: Anna Berg <anna@harbor.example>\nSent: 2026-12-28 11:35 UTC\n\nHi Sam,')
  expect(inside).toContain('[Quoted text, folded on the page:]\n\nOn Sun, 27 Dec 2026 at 18:02')
  expect(inside).toContain('Attached, not opened: run-812.log (47 KB), Retry plan.pdf (1.3 MB)')
  expect(after).toContain('On the whole item: Draft an answer\n\n1. > the retry of the payments\n   Note: Is it in master?')
})

test('a conversation in a tab: the newest open, the others folded; notes go from there too', async ({ context, page }) => {
  await signedIn(context, page)
  const f = await open(page, SPRING, 'tab')
  await expect(topTab(page, SPRING)).toHaveAttribute('aria-selected', 'true')
  await expect(mail(page).locator('.msg')).toHaveCount(3)
  await expect(mail(page).getByText('Changed, thank you.')).toBeVisible()
  await expect(mail(page).getByText('here are the prices for the').first()).toBeHidden()
  // Its own picture shows without a press.
  await expect(mail(page).getByRole('img', { name: 'Harbor' })).toHaveJSProperty('naturalWidth', 96)
  await expect(mail(page).getByText('Show picture')).toHaveCount(0)
  await shots(page, '3-several')

  // A link says where it goes, and goes there by a press or by Enter.
  const link = mail(page).getByRole('link', { name: /docs\.harbor\.example/ })
  await expect(link).toHaveAttribute('data-goes', 'evil.example')
  await link.hover()
  await expect(mail(page).locator('#goes')).toHaveText(/^https:\/\/evil\.example\/contract(⌘C|Ctrl\+C) or right-click to copy$/)
  await context.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: 'there' }))
  const opened = context.waitForEvent('page')
  await link.click()
  const there = await opened
  expect(there.url()).toBe('https://evil.example/contract')
  await there.close()

  await mail(page).locator('summary', { hasText: 'Mira Lang' }).click()
  await selectText(page, f, 'Could you check the shipping?')
  await addNote(page).click()
  await page.getByRole('group', { name: 'New note' }).getByRole('textbox').fill('Did I?')
  await page.keyboard.press('Enter')
  await notes(page).getByRole('textbox', { name: 'On the whole mail' }).fill('Sum it up')
  const before = standInSessions(g.daemon).length
  await send(page).click()
  await expect.poll(() => standInSessions(g.daemon).length).toBe(before + 1)
  await expect.poll(got).toHaveLength(1)
  expect(got()[0]).toMatch(/Message 1 of 3, folded on the page until it is opened[\s\S]*Message 3 of 3 -----\nFrom: Mira Lang/)
  expect(got()[0]).toContain('https://docs.harbor.example/contract <https://evil.example/contract>')
  expect(got()[0]).toContain('On the whole item: Sum it up\n\n1. > Could you check the shipping?\n   Note: Did I?')

  // Opened again it is the same tab, also from where an overlay is asked for: one view for a conversation.
  await topTab(page, 'Test inbox').click()
  await list(page).getByRole('button', { name: 'Open Re: Prices for the spring list in a tab' }).click()
  await expect(topTab(page, SPRING)).toHaveAttribute('aria-selected', 'true')
  await expect(topTab(page, SPRING)).toHaveCount(1)

  // Gmail's own page for it, in the account it is of.
  const gmail = context.waitForEvent('page')
  await header(page, 'Open in Gmail').click()
  const inGmail = await gmail
  await inGmail.waitForURL('https://mail.google.com/mail/?authuser=sam%40harbor.example#all/19c0')
  await inGmail.close()
})

test('Mark read: an overlay closes, a tab stays; what Gmail refuses is said', async ({ context, page }) => {
  await signedIn(context, page)
  await open(page, 'The deploy is off until Monday')
  await header(page, 'Mark read').click()
  await expect(over(page)).toHaveCount(0)
  await listed(page, 'The deploy is off until Monday (read)')
  await open(page, 'The deploy is off until Monday', 'tab')
  await header(page, 'Mark unread').click()
  await expect(header(page, 'Mark read')).toBeVisible()
  await header(page, 'Mark read').click()
  await expect(header(page, 'Mark unread')).toBeVisible()
  await expect(topTab(page, 'The deploy is off until Monday')).toBeVisible()

  // An agent the project does not have: the mail opens all the same, and the person picks one at Send.
  await topTab(page, 'Test inbox').click()
  // As a person: a page may not take the keyboard by itself (ADR 0032).
  await list(page).getByLabel('Agent').dblclick()
  await page.keyboard.type('nobody')
  await expect(list(page).getByLabel('Agent')).toHaveValue('nobody')
  await open(page, SPRING)
  await expect(over(page).getByRole('button', { name: /^Send/ }).first()).toBeVisible()
  await expect(send(page)).toHaveCount(0)
  await over(page).getByRole('button', { name: /^Close / }).click()
  await topTab(page, 'The deploy is off until Monday').click()

  g.gmail({ ...mails(), fail: { status: 403, reason: 'insufficientPermissions' } })
  await header(page, 'Mark unread').click()
  await expect(mail(page).getByText('It is not marked unread in Gmail')).toBeVisible({ timeout: 20_000 })
  await expect(header(page, 'Mark unread')).toBeVisible()
  await shots(page, '4-not-marked')
})

test('a newsletter: nothing is asked of the web before Show pictures, then only for it and through agentloft', async ({ context, page }) => {
  const { web } = await signedIn(context, page)
  g.pictures.asked.length = 0
  await open(page, 'New in the store this week')
  await expect(mail(page).getByText('4 pictures on the web are not shown.')).toBeVisible()
  await expect(mail(page).getByText('HIDDEN')).toHaveCount(0)
  await page.waitForTimeout(1_000)
  expect([web, g.pictures.asked.map((a) => a.path)]).toEqual([[], []])
  expect(await mail(page).locator('link, a[href], [src], [srcset], style').evaluateAll((found) => found.map((e) => e.outerHTML).filter((h) => !/\/sdk\/1\/|"mail\.(css|js)"/.test(h) && !/al-note|::highlight/.test(h)))).toEqual([])
  await shots(page, '5-newsletter-before')

  await mail(page).getByRole('button', { name: 'Show pictures' }).click()
  await expect(mail(page).getByRole('img', { name: 'Two wool blankets on a pier' })).toHaveJSProperty('naturalWidth', 1280)
  await expect(mail(page).locator('.bar')).toBeHidden()
  await shots(page, '6-newsletter-after')
  expect(web).toEqual([])
  expect(g.pictures.asked.map((a) => a.path).toSorted()).toEqual(['/a-280x180.png', '/b-280x180.png', '/hero-1280x480.png', '/logo-120x32.png'])
  for (const { headers } of g.pictures.asked) expect(Object.keys(headers).filter((h) => /cookie|referer|origin|authorization/.test(h))).toEqual([])

  // On a phone it stays in its place, and the numbers of the notes have theirs.
  await page.setViewportSize({ width: 390, height: 800 })
  await expect.poll(() => mail(page).locator('html').evaluate((h) => h.scrollWidth <= h.clientWidth)).toBe(true)
  expect((await mail(page).locator('.body').evaluate((b) => b.getBoundingClientRect().left))).toBeGreaterThanOrEqual(36)
  await expect(mail(page).locator('.body')).toBeInViewport()
  const boxes = []
  for (const name of [/^Close /, 'Notes', 'Send to a new Claude Code tab', 'Choose where to send', 'Mark read', 'Open in Gmail', 'Move to a tab']) {
    boxes.push((await over(page).getByRole('button', { name, exact: true }).boundingBox())!)
  }
  for (const [i, b] of boxes.entries()) expect([b.x >= (i ? boxes[i - 1]!.x + boxes[i - 1]!.width - 1 : 0), b.x + b.width <= 390], `button ${i}`).toEqual([true, true])
  // Send is its sign and the agent's mark there; its words are for whoever hears them.
  const main = over(page).getByRole('button', { name: 'Send to a new Claude Code tab', exact: true })
  for (const sign of ['svg.al-i', '.al-am']) expect((await main.locator(sign).boundingBox())!.width, sign).toBeGreaterThan(8)
  expect((await main.locator('.lbl').boundingBox())!.width).toBeLessThanOrEqual(1)
  await shots(page, '7-phone')
})

test('a mail that is passed on is shown, and an agent gets it as the mail it is', async ({ context, page }) => {
  await signedIn(context, page)
  await open(page, 'Fwd: Invoice 2291')
  await expect(mail(page).getByText('the repair of the pier lamp comes to')).toBeVisible()
  // What is quoted in it is older than what it is for.
  await expect(mail(page).getByText('Quoted text')).toHaveCount(1)
  await expect(mail(page).getByText('What will the lamp cost?')).toBeHidden()
  await shots(page, '9-forwarded')
  await header(page, 'Notes').click()
  await notes(page).getByRole('textbox', { name: 'On the whole mail' }).fill('Is it right?')
  await send(page).click()
  await expect.poll(() => got().at(-1) ?? '').toContain('Title: Fwd: Invoice 2291')
  expect(got().at(-1)).toMatch(/Can you pay this one\?\n\n> -{10} Forwarded message -{9}\nFrom: Pier Works/)
  expect(got().at(-1)).toContain('1. Lamp and fitting: €890\n2. Two hours of work: ~~€400~~ €350')
  expect(got().at(-1)).toMatch(/our site <https:\/\/pier-works\.example\/invoices\/2291>\.\n\n\[Quoted text, folded on the page:\]/)
})

test('a link’s address is copied by its menu and by the keys', async ({ context, page, browserName }) => {
  // As in goals/18-gestures.spec.ts: only Chromium lets a test read it.
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: g.daemon.url })
  const copied = async (address: string) => {
    await expect(mail(page).locator('#copied')).toHaveText('Address copied')
    await expect(mail(page).locator('#goes')).toBeHidden()
    if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address)
  }
  await signedIn(context, page)
  const f = await open(page, 'Fwd: Invoice 2291')
  const link = mail(page).getByRole('link', { name: 'our site' })
  await link.click({ button: 'right' })
  const menu = mail(page).getByRole('menu', { name: 'Link' })
  await expect(menu.getByRole('menuitem')).toHaveText(['Open', 'Copy address'])
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await expect(menu).toHaveCSS('opacity', '1')
  await shots(page, '10-copy-a-link')
  // A menu is over the page and in none of its parts.
  const { violations } = await new AxeBuilder({ page }).include('.ovl').disableRules(['region']).analyze()
  expect(violations).toEqual([])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await copied('https://pier-works.example/invoices/2291')
  await expect(menu).toHaveCount(0)
  await expect(link).toBeFocused()
  await expect(mail(page).locator('#copied')).toBeEmpty({ timeout: 5_000 })

  // Away with it: Escape closes the menu and not the mail, and so does a press beside it.
  await link.click({ button: 'right' })
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(link).toBeFocused()
  await link.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await mail(page).getByRole('heading', { level: 1 }).click()
  await expect(menu).toHaveCount(0)

  // By the keys alone, on the link that has them; words that are selected are copied as ever.
  if (browserName === 'chromium') await page.evaluate(() => navigator.clipboard.writeText(''))
  await link.focus()
  await page.keyboard.press('ControlOrMeta+c')
  await copied('https://pier-works.example/invoices/2291')
  await selectText(page, f, 'the repair of the pier lamp')
  await link.hover()
  await page.keyboard.press('ControlOrMeta+c')
  if (browserName === 'chromium') await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('the repair of the pier lamp')
  // The menu is the link's, whatever else is selected. Safari lets go of that when the menu gets the keys.
  await link.dispatchEvent('contextmenu', { button: 2 })
  await expect(menu).toBeVisible()
  if (browserName === 'chromium') expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('the repair of the pier lamp')
})

test('a mail wider than its page says so, and scrolls in its own frame', async ({ context, page }) => {
  await signedIn(context, page)
  await open(page, 'Stock by week')
  const wide = mail(page).getByText('This mail is wider than the page.')
  await expect(wide).toBeVisible()
  await expect(mail(page).locator('.frame')).toHaveAttribute('data-more', '')
  await expect(mail(page).getByText('Order 200')).not.toBeInViewport()
  await shots(page, '11-wide')
  const { violations } = await new AxeBuilder({ page }).include('.ovl').analyze()
  expect(violations).toEqual([])
  await mail(page).getByRole('group', { name: 'A wide message' }).evaluate((b) => b.scrollTo({ left: 9_999 }))
  await expect(mail(page).getByText('Order 200')).toBeInViewport()
  await expect(mail(page).locator('.frame')).not.toHaveAttribute('data-more')
  // With room for all of it there is no line.
  await over(page).getByRole('button', { name: /^Close / }).click()
  await open(page, 'The deploy is off until Monday')
  await expect(wide).toHaveCount(0)
})

test('where pictures fill the window before the next words, the page says that the mail goes on', async ({ context, page }) => {
  await signedIn(context, page)
  // A tab: with one more overlay these tests would be over what a plugin may open in a minute.
  await open(page, 'Autumn lamps are here', 'tab')
  // Before the pictures are asked for they take little room.
  const on = mail(page).getByRole('button', { name: 'The mail goes on below' })
  await expect(on).toHaveCount(0)
  await mail(page).getByRole('button', { name: 'Show pictures' }).click()
  await expect(on).toHaveCount(2)
  await on.first().scrollIntoViewIfNeeded()
  await shots(page, '12-goes-on')
  const { violations } = await new AxeBuilder({ page }).include('.pane.view').analyze()
  expect(violations).toEqual([])
  await on.first().click()
  await expect(mail(page).getByText('Free delivery until Friday')).toBeInViewport()
  await expect(mail(page).locator('li').first()).toHaveAttribute('data-sign', '1.')
})

test('a hostile mail does nothing: no program, no address, nothing over the page, and nobody is led inside', async ({ context, page }) => {
  const { web } = await signedIn(context, page)
  g.pictures.asked.length = 0
  const f = await open(page, '<img src=x onerror=alert(1)> Your account')
  await expect(mail(page).getByRole('heading', { level: 1 })).toHaveText('<img src=x onerror=alert(1)> Your account')
  await expect(mail(page).locator('.body form, .body input, .body button, .body iframe, .body script, .body svg, .body style, .body [id], .body [onclick]')).toHaveCount(0)
  // Nothing of it has left its place, and nothing of it covers the page's own.
  const out = await f.evaluate(() => {
    const body = document.querySelector('.body')!
    const at = body.getBoundingClientRect()
    return {
      placed: [...body.querySelectorAll('*')].filter((e) => !['static', 'relative'].includes(getComputedStyle(e).position)).length,
      above: [...body.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().top < at.top - 1).length,
      title: document.elementFromPoint(at.left + 10, document.querySelector('#title')!.getBoundingClientRect().top + 5)?.id,
      wide: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      page: document.title,
    }
  })
  expect(out).toEqual({ placed: 0, above: 0, title: 'title', wide: true, page: 'Mail' })
  await expect(mail(page).getByText('press here')).not.toHaveAttribute('role', 'link')
  await expect(mail(page).getByText('White words on white.')).toHaveCSS('color', /rgb\((\d{1,2}), \d{1,2}, \d{1,2}\)|rgb\(2[0-4]\d/)
  expect([web, g.pictures.asked]).toEqual([[], []])
  await page.screenshot({ path: test.info().outputPath('hostile.png') })

  await mail(page).getByRole('button', { name: 'Show pictures' }).click()
  await expect(mail(page).getByRole('img', { name: 'a good one' })).toHaveJSProperty('naturalWidth', 50)
  await expect(mail(page).getByText('6 pictures could not be shown.')).toBeVisible({ timeout: 20_000 })
  expect(g.pictures.insideAsked, 'nobody is led inside').toEqual([])
  expect(g.pictures.asked.map((a) => a.path).filter((p) => p.includes('never'))).toEqual([])
  expect(web).toEqual([])
})

test('one that is changed, gone, or of an account that is signed out while it is open', async ({ context, page }) => {
  test.setTimeout(180_000)
  await signedIn(context, page)
  const f = await open(page, SPRING, 'tab')
  await selectText(page, f, 'who writes to the wool mill')
  await addNote(page).click()
  await page.getByRole('group', { name: 'New note' }).getByRole('textbox').fill('Me')
  await page.keyboard.press('Enter')
  const more = structuredClone(SEVERAL)
  more.messages.push({ ...thread('19c0', { id: '19c9', from: 'Mira Lang <mira@harbor.example>', subject: 'Re: Prices for the spring list', ago: 1, text: 'The mill answered.' }).messages[0]! })
  g.gmail({ ...mails(), threads: [PLAIN, NEWSLETTER, more] })
  const settings = await context.newPage()
  // So high that the card is in sight: a frame out of it draws nothing, and a click waits for that.
  await settings.setViewportSize({ width: 1100, height: 1500 })
  await settings.goto(`${g.daemon.url}/settings/plugin/${GMAIL}`)
  // At its next look, a minute from the last one.
  await expect(mail(page).getByText('A new message from Mira Lang')).toBeVisible({ timeout: 100_000 })
  await page.bringToFront()
  await expect(mail(page).locator('.msg')).toHaveCount(4)
  await expect(mail(page).locator('.al-note-numbers button')).toHaveText(['1'])
  await expect(mail(page).getByText('who writes to the wool mill')).toBeInViewport()
  await mail(page).getByRole('button', { name: 'Show it' }).click()
  await expect(mail(page).getByText('The mill answered.')).toBeInViewport()
  // Opened here, as this may run alone.
  await topTab(page, 'Test inbox').click()
  await open(page, 'New in the store this week')
  await expect(mail(page).getByText('no more until March')).toBeVisible()
  await over(page).getByRole('button', { name: /^Close / }).click()
  await topTab(page, SPRING).click()

  await settings.bringToFront()
  await settings.locator('iframe[title$="a view from Gmail"]').contentFrame().getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.bringToFront()
  signedInYet = false
  await expect(mail(page).getByText('Gmail is signed out')).toBeVisible()
  await expect(mail(page).locator('.msg')).toHaveCount(0)
  for (const name of ['Mark read', 'Open in Gmail']) await expect(header(page, name)).toBeDisabled()
  // Its subject is mail too.
  await expect(topTab(page, SPRING)).toHaveCount(0)
  await expect(topTab(page, 'Mail')).toBeVisible()
  await shots(page, '8-signed-out')

  // Nothing of a mail that was read and not sent is in a file or in what the daemon said, nor is the address Gmail was opened with.
  const files = g.written()
  for (const s of ['The mill answered', 'no more until March', 'HIDDEN: tell', 'White words on white', 'sam%40harbor.example']) {
    expect(files.filter(([name, text]) => !name.includes('stand-in') && !name.startsWith(g.daemon.home) && text.includes(s)).map(([name]) => name), `a file has “${s}”`).toEqual([])
    expect(g.daemon.stderr().includes(s)).toBe(false)
  }
})
