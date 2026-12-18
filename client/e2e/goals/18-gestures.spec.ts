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
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})

const chromium = (page: Page) => page.context().browser()?.browserType().name() === 'chromium'

async function clipboard(context: BrowserContext, page: Page): Promise<string> {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url })
  return page.evaluate(() => navigator.clipboard.readText())
}

test('after a click in the page, a link opens', async ({ context, page }) => {
  const v = await untilReady(page, zone)
  await v.page.getByLabel('Link').fill(landing)
  const opened = context.waitForEvent('page')
  await v.page.getByRole('button', { name: 'Open link' }).click()
  const popup = await opened
  await expect(popup).toHaveURL(landing)
  await expect(shown(v.page, 'Effect')).toHaveText('done')
  await popup.close()
})

test('without a click the frame asks first, and Open opens', async ({ context, page }) => {
  await untilReady(page, zone)
  await probeOk(owner, project, ['post', JSON.stringify({ t: 'open-now', url: landing })])
  await expect(page.getByText(/Test runtime wants to open/)).toBeVisible()
  await expect(page.getByText(new URL(landing).host).first()).toBeVisible()
  // Nothing opened on its own.
  expect(context.pages()).toHaveLength(1)
  const opened = context.waitForEvent('page')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  const popup = await opened
  await expect(popup).toHaveURL(landing)
  await popup.close()
})

test('after a click the text is copied; without one the frame asks', async ({ context, page }) => {
  const v = await untilReady(page, zone)
  await v.page.getByRole('button', { name: 'Copy text' }).click()
  await expect(shown(v.page, 'Effect')).toHaveText('done')
  if (chromium(page)) expect(await clipboard(context, page)).toBe('probe-copied')

  await probeOk(owner, project, ['post', JSON.stringify({ t: 'copy-now' })])
  await expect(page.getByText(/Test runtime wants to copy/)).toBeVisible()
  await page.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page.getByText(/Test runtime wants to copy/)).toBeHidden()
  if (chromium(page)) expect(await clipboard(context, page)).toBe('probe-copied-later')
})
