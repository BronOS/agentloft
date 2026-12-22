// Goal 14: a view's page is a sandboxed stranger. It cannot read the client's localStorage or cookies, reach its
// parent, fetch the daemon or the net, or open the daemon's socket; its iframe has exactly `allow-scripts`. Opened as
// a top-level URL it is still opaque (the CSP header sandboxes it). A nested sandboxed `srcdoc` frame renders with a
// `data:` image. When the page navigates itself, the instance ends: "This view left its page", and Reload brings it
// back.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { freshProject } from './layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, shown, showProject, signInTrusted, untilReady } from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let placement: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installTestPlugins(daemon, [project])
  placement = await openView(owner, project, 'zone', 'sandbox')
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})

test('the frame has exactly allow-scripts, and the page reaches nothing of the client', async ({ page }) => {
  const v = await untilReady(page, placement)
  const iframe = v.box.locator('xpath=self::iframe').or(v.box.locator('iframe')).first()
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
  // The client's own credential is in its localStorage: the page must not see it.
  expect(await page.evaluate(() => localStorage.getItem('agentloft.owner'))).toBeTruthy()

  await v.page.getByRole('button', { name: 'Probe the sandbox' }).click()
  const results = v.page.getByRole('list', { name: 'Sandbox results' }).getByRole('listitem')
  await expect(results).toHaveCount(6)
  for (const line of ['localStorage', 'cookie', 'parent', 'daemon', 'net', 'socket'])
    await expect(results.filter({ hasText: new RegExp(`^${line}:`) })).toHaveText(`${line}: blocked`)
})

test('a nested sandboxed srcdoc frame renders its data: image', async ({ page }) => {
  const v = await untilReady(page, placement)
  const img = v.page.frameLocator('iframe[title="Nested original"]').getByRole('img', { name: 'Nested dot' })
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(4)
})

test('opened as a top-level URL the page is still opaque', async ({ context, page }) => {
  const v = await untilReady(page, placement)
  const src = await v.box.locator('xpath=self::iframe').or(v.box.locator('iframe')).first().getAttribute('src')
  expect(src).toMatch(/\/v\/[^/]+\/test\.runtime@1\.0\.0\//)
  const top = await context.newPage()
  const res = await top.goto(new URL(src!, daemon.url).href)
  expect(res?.status()).toBe(200)
  const csp = res!.headers()['content-security-policy'] ?? ''
  expect(csp).toMatch(/^sandbox allow-scripts/)
  // An opaque origin: no storage at all, so the client's credential cannot be read even here.
  expect(await top.evaluate(() => origin)).toBe('null')
  expect(await top.evaluate(() => { try { return localStorage.getItem('agentloft.owner') } catch { return 'blocked' } })).toBe('blocked')
  await top.close()
})

test('a page cannot take what it shows to another site', async ({ page }) => {
  const hits: string[] = []
  const elsewhere = createServer((q, r) => {
    hits.push(q.url ?? '')
    r.end('taken')
  })
  await new Promise<void>((ok) => elsewhere.listen(0, '127.0.0.1', ok))
  try {
    const v = await untilReady(page, placement)
    const to = `http://localhost:${(elsewhere.address() as AddressInfo).port}/?what=secret`
    await v.page.locator('body').evaluate((_b, u) => void (location.href = u), to)
    await expect(v.state).toHaveAttribute('data-view-state', 'left')
    expect(hits).toEqual([])
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect(v.state).toHaveAttribute('data-view-state', 'ready')
    // Nor through the page the Browser's are framed in: it is blank there, and frames nothing by itself.
    await v.page.locator('body').evaluate((_b, u) => void (location.href = u), `${daemon.url}/page-frame?${to}#${to}`)
    await expect(v.state).toHaveAttribute('data-view-state', 'left')
    expect(hits).toEqual([])
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  } finally {
    elsewhere.close()
  }
})

test('a page that navigates itself loses its channel; Reload brings it back', async ({ page }) => {
  const v = await untilReady(page, placement)
  await v.page.getByRole('button', { name: 'Leave this page' }).click()
  await expect(v.state).toHaveAttribute('data-view-state', 'left')
  await expect(page.getByText('This view left its page')).toBeVisible()
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await expect(shown(v.page, 'Host')).toHaveText('zone')
})
