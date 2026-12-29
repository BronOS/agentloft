// Goal 18: a page's effects need the person's click. After a click in the page, a link opens (a new window here; the
// desktop app's bridge in desktop/e2e) and text is copied. Without a click the frame asks first, one click: "Test
// runtime wants to open 127.0.0.1:…" [Open], and the same for a copy. The client stamps the gesture from its own
// `navigator.userActivation`; the page cannot claim one. Clipboard contents are read in Chromium only (WebKit's
// clipboard is not readable from a test); WebKit checks the same paths without reading it.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { BrowserContext, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { freshProject } from './layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, probeOk, shown, showProject, signInTrusted, untilReady } from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let zone: number
let server: Server
let landing: string
test.beforeAll(async () => {
  // Where links go: a page on this machine, so nothing leaves it.
  server = createServer((_req, res) => res.end('<!doctype html><title>Landing</title><p>landed</p>'))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  landing = `http://127.0.0.1:${(server.address() as AddressInfo).port}/landing`
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installTestPlugins(daemon, [project])
  zone = await openView(owner, project, 'zone', 'gestures')
})
test.afterAll(async () => {
  await daemon?.stop()
  server?.close()
})
const chromium = (page: Page) => page.context().browser()?.browserType().name() === 'chromium'

test.beforeEach(async ({ context, page }) => {
  // Chromium's test browser refuses the clipboard until granted (a person's browser allows a write in a click); then
  // the client's copy fails and it asks instead, which is not what the copy tests check.
  if (chromium(page)) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url })
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})


async function clipboard(context: BrowserContext, page: Page): Promise<string> {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url })
  return page.evaluate(() => navigator.clipboard.readText())
}

test('after a click in the page, a link opens', async ({ context, page }) => {
  const v = await untilReady(page, zone)
  // A person clicks the field first: a page field focused with no click is the page taking the keys.
  await v.page.getByLabel('Link').click()
  await v.page.getByLabel('Link').fill(landing)
  const opened = context.waitForEvent('page')
  await v.page.getByRole('button', { name: 'Open link' }).click()
  const popup = await opened
  await expect(popup).toHaveURL(landing)
  await expect(shown(v.page, 'Effect')).toHaveText('done')
  await popup.close()
})

const hellos = async () =>
  ((await probeOk(owner, project, ['seen', 'view.message'])).seen as { data: { t?: string } }[]).filter((s) => s.data?.t === 'hello').length

/**
 * A window nothing has clicked, its view connected, and no click still counting. The client takes "the person just
 * clicked" from its window's `navigator.userActivation`. Playwright's Chromium activates a page right after `goto` and
 * at every evaluate (a check of a window's content counts as a click there for a few seconds), so: a new tab only
 * navigated, the old one closed (it was checked, it would act at once), its page's arrival learned from the backend
 * (its `hello`), and the window's own word, a console line from a script that reads its activation without a gesture,
 * that it is no longer active.
 */
async function untouched(context: BrowserContext, page: Page): Promise<Page> {
  const before = await hellos()
  const fresh = await context.newPage()
  // A console line, not a binding: answering a binding is an evaluate in the page, and that counts as a click again.
  const isQuiet = fresh.waitForEvent('console', { predicate: (m) => m.text() === 'agentloft-e2e: no click counts now', timeout: 30_000 })
  await fresh.addInitScript(() => {
    if (window !== window.top) return
    const watch = setInterval(() => {
      // Once activated (the navigation), and then no longer.
      if (!navigator.userActivation?.hasBeenActive || navigator.userActivation.isActive) return
      clearInterval(watch)
      console.log('agentloft-e2e: no click counts now')
    }, 50)
  })
  await page.close()
  await fresh.goto(`${daemon.url}/p/${project}`)
  await expect.poll(hellos, { message: 'the new page said hello to its backend' }).toBeGreaterThan(before)
  await isQuiet
  return fresh
}

test('without a click the frame asks first, and Open opens', async ({ context, page: first }) => {
  const page = await untouched(context, first)
  await probeOk(owner, project, ['post', JSON.stringify({ t: 'open-now', url: landing })])
  await expect(page.getByText(/Test runtime wants to open/).first()).toBeVisible()
  // One ask for one act: not one in the frame and another in the window's notices.
  await expect(page.getByText(/Test runtime wants to open/)).toHaveCount(1)
  await expect(page.getByText(new URL(landing).host).first()).toBeVisible()
  // Nothing opened on its own.
  expect(context.pages()).toHaveLength(1)
  const opened = context.waitForEvent('page')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  const popup = await opened
  await expect(popup).toHaveURL(landing)
  await popup.close()
})

test('after a click the text is copied', async ({ context, page }) => {
  const v = await untilReady(page, zone)
  await v.page.getByRole('button', { name: 'Copy text' }).click()
  await expect(shown(v.page, 'Effect')).toHaveText('done')
  if (chromium(page)) expect(await clipboard(context, page)).toBe('probe-copied')
})

test('without a click the frame asks before copying', async ({ context, page: first }) => {
  const page = await untouched(context, first)
  await probeOk(owner, project, ['post', JSON.stringify({ t: 'copy-now' })])
  await expect(page.getByText(/Test runtime wants to copy/).first()).toBeVisible()
  // One ask for one act: not one in the frame and another in the window's notices.
  await expect(page.getByText(/Test runtime wants to copy/)).toHaveCount(1)
  await page.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page.getByText(/Test runtime wants to copy/)).toBeHidden()
  if (chromium(page)) expect(await clipboard(context, page)).toBe('probe-copied-later')
})

test('a click handed on brings the provider’s page to the front, and the next click right after it does too', async ({ page }) => {
  const v = await untilReady(page, zone)
  const front = v.page.getByRole('button', { name: 'Provider to the front' })
  await front.click()
  await expect(shown(v.page, 'Handed on')).toHaveText('1 opened')
  const tab = page.getByRole('tab', { name: /Provider page/ })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText(/wants to show/)).toHaveCount(0)
  // Well within the seconds in which the browser still calls the first one active: a click of its own.
  await front.click()
  await expect(shown(v.page, 'Handed on')).toHaveText('2 revealed')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
})

test('a click handed on that came to nothing, or one that opened a link, leaves the next click a new one', async ({ context, page }) => {
  const v = await untilReady(page, zone)
  const front = v.page.getByRole('button', { name: 'Provider to the front' })
  const said = shown(v.page, 'Handed on')
  // Each next click is well within the seconds in which the browser still calls the one before it active.
  await v.page.getByRole('button', { name: 'Provider that does nothing with it' }).click()
  await expect(said).toHaveText('1 nothing')
  await front.click()
  await expect(said).toHaveText(/^2 (opened|revealed)$/)
  await v.page.getByLabel('Link').click()
  await v.page.getByLabel('Link').fill(landing)
  const opened = context.waitForEvent('page')
  // The tests before this one opened and copied, too: the daemon takes three in 10 s, and one it refuses opens nothing.
  await expect(async () => {
    await v.page.getByRole('button', { name: 'Open link' }).click()
    await expect(shown(v.page, 'Effect')).toHaveText('done', { timeout: 1000 })
  }).toPass({ intervals: [2000] })
  await (await opened).close()
  await front.click()
  await expect(said).toHaveText('3 revealed')
})
