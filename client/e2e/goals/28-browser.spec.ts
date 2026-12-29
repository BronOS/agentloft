// Goal 28: the Browser. A page opens in the right panel without taking the keyboard, as a tab or an overlay too; it keeps
// its state when it moves; a file shows by its path and its key is on no screen; a page can neither move the window nor
// read a hidden file; a server that starts late loads by itself; a folder outside the project is asked about in the
// page's place; a guest sees that a page is open, and nothing of it.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PageInfo, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { FrameLocator, Locator, Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { joinAsGuest, recordViolations } from '../pages.ts'
import { aloft, expect, fileText, sync, test } from './helpers.ts'
import { catTo, freshProject, menu, open, overlay, rightPanel, topTab, inStrip, shownIn } from './layout-helpers.ts'
import { showProject, signInTrusted } from './plugin-helpers.ts'

// A trace's snapshots run code in every frame, and in the window whenever a frame comes; Chromium takes that for an act of
// the person's in it. What a page may do without one is what is tested here, so the traces come without them.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
let folder: string
let site: Server
let siteUrl: string

const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}</body>`

test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.trusted()
  const p = await freshProject(daemon, owner, 'harbor', 0)
  project = p.project
  folder = `${daemon.home}/harbor`
  t1 = await open(owner, project, 'keys', { launch: catTo(`${daemon.home}/keys`) })
  writeFileSync(`${folder}/mock.html`, html('Mock', '<button onclick="n.textContent=+n.textContent+1">Count</button><output id=n>0</output><script src="part.js"></script>'))
  writeFileSync(`${folder}/part.js`, "document.body.append('part loaded')")
  writeFileSync(`${folder}/grab.html`, html('Grab', '<input autofocus id=i><script>let n = 0; setInterval(() => { i.focus(); if (++n === 10) console.log("tried") }, 30)</script>'))
  writeFileSync(`${folder}/.env`, 'SECRET=1')
  writeFileSync(
    `${folder}/bad.html`,
    html('Bad', "<output id=o></output><script>fetch('.env').then(r => { o.textContent = 'env ' + r.status }); try { top.location = 'https://example.com/' } catch (e) { document.body.append('stopped') }</script>"),
  )
  mkdirSync(`${daemon.home}/elsewhere`)
  writeFileSync(`${daemon.home}/elsewhere/out.html`, html('Out', 'from elsewhere'))
  site = createServer((q, r) => {
    if (q.url === '/no-frames') r.setHeader('X-Frame-Options', 'DENY')
    r.setHeader('Content-Type', 'text/html')
    r.end(html('Site', `at ${q.url}`))
  })
  await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok))
  siteUrl = `http://localhost:${(site.address() as AddressInfo).port}`
})
test.afterAll(async () => {
  site?.close()
  await daemon?.stop()
})
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})
test.afterEach(async () => {
  for (const p of await pages()) await owner.call('browser.close', { page: p.id })
})

const pages = async (): Promise<PageInfo[]> => (await sync(owner)).pages
const box = (page: Page, id: number): Locator => page.locator(`[data-page="${id}"]`)
const inside = (page: Page, id: number): FrameLocator => box(page, id).locator('iframe').contentFrame().locator('iframe').contentFrame()
const address = (page: Page, id: number): Locator => box(page, id).getByRole('textbox', { name: 'Address or file' })

/** As a person at a shell in the project's folder. */
async function cli(...args: string[]): Promise<number> {
  const r = await aloft(daemon, ['browser', ...args, '--project', folder])
  expect(r.code, r.err).toBe(0)
  return (JSON.parse(r.out.split('\n')[0]!) as { page: number }).page
}

async function within(inner: Locator, outer: Locator) {
  await expect
    .poll(async () => {
      const [a, b] = [await inner.boundingBox(), await outer.boundingBox()]
      return !!a && !!b && a.width > 0 && a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1
    })
    .toBe(true)
}

test('a file opens in the right panel, by its path, and the typing stays in the terminal', async ({ page }) => {
  const seen = await recordViolations(page)
  await showProject(page, daemon, project)
  await page.getByRole('main').locator('.xterm').first().click()
  await page.keyboard.type('one')
  const id = await cli('open', `${folder}/mock.html`)
  await expect(rightPanel(page)).toBeVisible()
  await expect(inside(page, id).getByText('part loaded')).toBeVisible()
  await within(box(page, id), rightPanel(page))
  await expect(address(page, id)).toHaveValue('mock.html')
  await page.keyboard.type('two')
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toContain('onetwo')
  // The key is in the frame's address only: not in the page's words, nor in what the daemon tells.
  const key = /[0-9a-f]{32}/
  expect(await box(page, id).locator('iframe').contentFrame().locator('iframe').getAttribute('src')).toMatch(key)
  expect(await page.locator('body').innerText()).not.toMatch(key)
  expect(JSON.stringify(await pages())).not.toMatch(key)
  expect(seen).toEqual([])
})

test('an agent’s page never takes the place of a panel’s terminal the person types in', async ({ page }) => {
  const t = await open(owner, project, 'side', { launch: catTo(`${daemon.home}/side`) })
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: t }, to: { kind: 'dock', where: 'right' } })
  const side = rightPanel(page).locator('.xterm')
  await side.click()
  await page.keyboard.type('one')
  const id = await cli('open', `${folder}/mock.html`)
  // Said on its own button of the panel's strip; the terminal is still all the panel shows.
  await expect(inStrip(page, 'right', 'mock.html, new')).toHaveAttribute('aria-pressed', 'false')
  await expect(shownIn(page, 'right')).toHaveAccessibleName('side')
  await page.keyboard.type('two')
  await expect.poll(() => fileText(`${daemon.home}/side`)).toContain('onetwo')
  await inStrip(page, 'right', 'mock.html, new').click()
  await expect(inside(page, id).getByText('part loaded')).toBeVisible()
  await expect(shownIn(page, 'right')).toHaveCount(2)
  await expect(inStrip(page, 'right', 'mock.html')).toHaveAccessibleName('mock.html')
  await owner.call('terminal.close', { terminal: t })
})

test('a page that keeps taking the keyboard is paused, and the keys stay in the terminal', async ({ page }) => {
  const terminal = page.getByRole('main').locator('.xterm').first()
  // The browser refuses a page the focus until the person has used it: no key is lost. What Playwright runs in a page counts
  // as their use of it, and it runs something in one that loads while it is at work: it does nothing until the page tried.
  const tried = page.waitForEvent('console', (m) => m.text() === 'tried')
  const id = await cli('open', `${folder}/grab.html`)
  await tried
  await expect(address(page, id)).toHaveValue('grab.html')
  await terminal.click()
  await page.keyboard.type('before', { delay: 40 })
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toMatch(/before$/)
  // Once they have, only the window's guard stands: they click in the page, then go back to the terminal.
  const b = (await box(page, id).locator('iframe').boundingBox())!
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
  await page.waitForTimeout(100)
  await terminal.click()
  // Chrome since 159 gives it none after that either: the window used up what was left of the person's click in it (ADR 0067). Where a
  // page may always take them, it is paused.
  const refused = await page.evaluate(() => {
    const d = document as unknown as Partial<Record<'permissionsPolicy' | 'featurePolicy', { features(): string[] }>>
    return (d.permissionsPolicy ?? d.featurePolicy)?.features().includes('focus-without-user-activation') ?? false
  })
  if (refused) {
    await page.keyboard.type('still-here', { delay: 100 })
    await expect.poll(() => fileText(`${daemon.home}/keys`)).toMatch(/still-here$/)
    await expect(page.getByText('grab.html was paused')).toHaveCount(0)
    return
  }
  await expect(page.getByText('grab.html was paused')).toBeVisible()
  await expect(box(page, id).locator('iframe')).toHaveCount(0)
  await page.keyboard.type('still-here')
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toMatch(/still-here$/)
  await page.getByRole('button', { name: 'Show it again' }).click()
  await expect(box(page, id).locator('iframe')).toHaveCount(1)
})

test('a page the person moves gets the keys', async ({ page }) => {
  writeFileSync(`${folder}/keys.html`, html('Keys', '<output id=k></output><script>addEventListener("keydown", (e) => k.textContent += e.key)</script>'))
  const id = await cli('open', `${folder}/keys.html`)
  await box(page, id).getByRole('button', { name: 'More' }).click()
  await menu(page).getByRole('menuitem', { name: 'Move to a tab' }).click()
  await expect(topTab(page, 'keys.html')).toHaveAttribute('aria-selected', 'true')
  await expect(inside(page, id).locator('#k')).toBeAttached()
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME')
  await page.keyboard.type('ab')
  await expect(inside(page, id).locator('#k')).toHaveText('ab')
})

test('it moves between the panel, a tab and an overlay without loading again', async ({ page }) => {
  const id = await cli('open', `${folder}/mock.html`)
  const count = inside(page, id).locator('#n')
  await inside(page, id).getByRole('button', { name: 'Count' }).click()
  await expect(count).toHaveText('1')
  const to = async (name: string) => {
    await box(page, id).getByRole('button', { name: 'More' }).click()
    await menu(page).getByRole('menuitem', { name }).click()
  }
  await to('Move to a tab')
  await expect(topTab(page, 'mock.html')).toHaveAttribute('aria-selected', 'true')
  await within(box(page, id), page.getByRole('main'))
  await expect(count).toHaveText('1')
  await to('Move to the right panel')
  await within(box(page, id), rightPanel(page))
  await expect(count).toHaveText('1')
  // An overlay is the browser's top layer: the page is drawn in its dialog, so there it loads anew.
  await to('Move to an overlay')
  await expect(overlay(page, /mock\.html/)).toBeVisible()
  await expect(inside(page, id).getByText('part loaded')).toBeVisible()
  await overlay(page, /mock\.html/).getByRole('button', { name: 'Close mock.html' }).click()
  await expect.poll(async () => (await pages()).length).toBe(0)
})

test('a page cannot move the window or read a hidden file', async ({ page }) => {
  const id = await cli('open', `${folder}/bad.html`)
  await expect(inside(page, id).locator('#o')).toHaveText(/env 4\d\d/)
  expect(page.url()).toContain(daemon.url)
  await expect(page.getByRole('banner')).toBeVisible()
})

test('from the + menu: an address, a refusal in its place, back and forward', async ({ page }) => {
  await page.getByRole('button', { name: /^New tab/ }).last().click()
  await menu(page).getByRole('menuitem', { name: /^Browser/ }).click()
  await expect(page.getByText('Type an address or a file name above')).toBeVisible()
  const id = (await pages())[0]!.id
  await expect(address(page, id)).toBeFocused()
  await address(page, id).fill(`${siteUrl}/a`)
  await page.keyboard.press('Enter')
  await expect(inside(page, id).getByText('at /a')).toBeVisible()
  await address(page, id).fill(`${siteUrl}/b`)
  await page.keyboard.press('Enter')
  await expect(inside(page, id).getByText('at /b')).toBeVisible()
  await address(page, id).fill('.env')
  await page.keyboard.press('Enter')
  await expect(page.getByText('Not shown: .env')).toBeVisible()
  await page.getByRole('button', { name: /^Back to/ }).click()
  await expect(inside(page, id).getByText('at /b')).toBeVisible()
  await box(page, id).getByRole('button', { name: 'Back', exact: true }).click()
  await expect(inside(page, id).getByText('at /a')).toBeVisible()
  await box(page, id).getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(inside(page, id).getByText('at /b')).toBeVisible()
})

test('a site that refuses frames says so; a server that starts late loads by itself', async ({ page }) => {
  const id = await cli('open', `${siteUrl}/no-frames`)
  await expect(page.getByText('can’t be shown inside another page')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open in a new tab' })).toBeVisible()

  const late = createServer((_q, r) => {
    r.setHeader('Content-Type', 'text/html')
    r.end(html('Late', 'up now'))
  })
  await new Promise<void>((ok) => late.listen(0, '127.0.0.1', ok))
  const port = (late.address() as AddressInfo).port
  await new Promise<void>((ok) => late.close(() => ok()))
  await owner.call('browser.go', { page: id, address: `localhost:${port}` })
  await expect(page.getByText(`Nothing answers at localhost:${port}`)).toBeVisible()
  await new Promise<void>((ok) => late.listen(port, '127.0.0.1', ok))
  await expect(inside(page, id).getByText('up now')).toBeVisible({ timeout: 15_000 })
  late.closeAllConnections()
  late.close()
})

test('a folder outside the project is asked about, shown, and taken back', async ({ page }) => {
  const id = await cli('open', `${daemon.home}/elsewhere/out.html`)
  await expect(page.getByText(/Show files from .*elsewhere in harbor\?/)).toBeVisible()
  await page.getByRole('button', { name: 'Show this folder' }).click()
  await expect(inside(page, id).getByText('from elsewhere')).toBeVisible()
  await box(page, id).getByRole('button', { name: 'More' }).click()
  await menu(page).getByRole('menuitem', { name: /Folders this project may show/ }).click()
  await page.getByRole('button', { name: /^Take back/ }).click()
  await expect(page.getByText('No other folder.')).toBeVisible()
  await page.keyboard.press('Escape')
  await box(page, id).getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByText(/Show files from .*elsewhere in harbor\?/)).toBeVisible()
})

test('a page in a split, closed with the keys’ own menu; the settings choose its place', async ({ page }) => {
  const id = await cli('open', '--tab', `${folder}/mock.html`)
  await owner.call('layout.move', { project, item: { kind: 'page', page: id }, to: { kind: 'beside', pane: t1, side: 'right' } })
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await expect(page.getByRole('group', { name: 'mock.html' })).toBeVisible()
  await expect(inside(page, id).getByText('part loaded')).toBeVisible()
  await page.getByRole('button', { name: 'Close mock.html' }).click()
  await expect.poll(async () => (await pages()).length).toBe(0)

  await page.goto(`${daemon.url}/settings/general`)
  await page.getByRole('group', { name: 'Open pages in' }).getByText('A tab').click()
  await expect.poll(async () => (await sync(owner)).settings?.browserPlace).toBe('tab')
  await cli('open', `${folder}/mock.html`)
  await expect.poll(async () => JSON.stringify((await sync(owner)).layouts[0]!.layout.main)).toContain('"page"')
})

test('a guest sees that a page is open, and nothing of it', async ({ context }) => {
  await cli('open', '--tab', `${folder}/mock.html`)
  const guest = await joinAsGuest(context, await daemon.invite({ project }))
  await guest.getByRole('tab', { name: /Browser|Page/ }).click()
  await expect(guest.getByText('The host has a page open here')).toBeVisible()
  expect(await guest.locator('body').innerText()).not.toContain('mock.html')
  await expect(guest.locator('.vframe iframe')).toHaveCount(0)
  // One opened while the guest is there, too.
  const later = await cli('open', `${folder}/bad.html`, '--tab', '--new')
  await guest.getByRole('tab', { name: /Browser|Page/ }).nth(1).click()
  await expect(guest).toHaveURL(new RegExp(`/w/${later}$`))
  await expect(box(guest, later).getByText('The host has a page open here')).toBeVisible()
})
