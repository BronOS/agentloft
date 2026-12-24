// Goal 30: agentloft from elsewhere. A browser under another name signs in with a one-time link, over plain HTTP and
// through a proxy that does HTTPS, and works as one here does: terminals, plugin views, copying. What means this
// computer (a file, its localhost) says so in place of the page. The daemon's own windows are told of the new client, and Remove
// ends it. From elsewhere the network settings end in a command; a reset asks first, and ends that connection.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import type { Daemon } from '../fixture.ts'
import { recordViolations } from '../pages.ts'
import { forwardProxy, httpsProxy, NAME, type Proxy } from './elsewhere.ts'
import { aloft, expect, fileText, test, typeLine } from './helpers.ts'
import { catTo, freshProject, open } from './layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, showProject, signInTrusted, untilReady } from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let forward: Proxy
let tls: Proxy
const contexts: BrowserContext[] = []

test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
  await open(owner, project, 'keys', { launch: catTo(`${daemon.home}/keys`) })
  writeFileSync(`${daemon.home}/harbor/mock.html`, 'a file here')
  await installTestPlugins(daemon, [project])
  forward = await forwardProxy()
  tls = await httpsProxy(Number(new URL(daemon.url).port))
})
test.afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close()
})
test.afterAll(async () => {
  forward?.close()
  tls?.close()
  await daemon?.stop()
})

const plain = () => `http://${NAME}:${new URL(daemon.url).port}`
const secure = () => `https://${NAME}:${tls.port}`

/** Sets the public URL as the person does, in a terminal here; then a browser elsewhere opens a link that starts with
 * it. */
async function comeIn(browser: Browser, url: string): Promise<{ page: Page; blocked: string[] }> {
  const set = await aloft(daemon, ['remote', 'set', '--public-url', url, '--yes'])
  expect(set.code, set.err).toBe(0)
  const { link } = await owner.call('access.pairLink', { client: true })
  expect(link.startsWith(`${url}/open#`), 'links start with the public URL').toBe(true)
  const context = await browser.newContext({ proxy: { server: `http://127.0.0.1:${forward.port}` }, ignoreHTTPSErrors: true })
  contexts.push(context)
  const page = await context.newPage()
  const blocked = await recordViolations(page)
  await page.goto(link)
  await expect(page.getByRole('banner')).toBeVisible()
  expect(page.url().startsWith(`${url}/`)).toBe(true)
  expect(page.url()).not.toContain('#')
  // Its terminal is attached before anything is typed. Nothing may end that connection: a change of the settings cuts
  // only those that came before it.
  const attached = page.waitForEvent('websocket').then((w) => w.waitForEvent('framereceived', (f) => typeof f.payload !== 'string'))
  await page.goto(`${url}/p/${project}`)
  await attached
  await expect(page.getByRole('banner')).toBeVisible()
  return { page, blocked }
}

for (const [how, url] of [['plain HTTP', plain], ['HTTPS from a proxy', secure]] as const) {
  test(`${how}: a browser elsewhere signs in and works`, async ({ browser }) => {
    const { page, blocked } = await comeIn(browser, url())
    expect(await page.evaluate(() => isSecureContext)).toBe(url().startsWith('https:'))
    await typeLine(page, `from ${how}`)
    await expect.poll(() => fileText(`${daemon.home}/keys`)).toContain(`from ${how}`)

    const placement = await openView(owner, project, 'zone', `far-${url().length}`)
    await untilReady(page, placement)
    await owner.call('view.close', { project, placement })

    // A file, and a server of the daemon's own computer: their address would mean this one.
    for (const [address, said] of [
      [`${daemon.home}/harbor/mock.html`, 'Files are shown only on their own computer'],
      ['http://localhost:9/', /runs on the daemon’s computer$/],
    ] as const) {
      const { page: made } = await owner.call('browser.open', { project, address })
      const box = page.locator(`[data-page="${made.id}"]`)
      await expect(box.getByText(said)).toBeVisible()
      await expect(box.locator('iframe')).toHaveCount(0)
      await owner.call('browser.close', { page: made.id })
    }
    if (url().startsWith('https:')) {
      const { page: made } = await owner.call('browser.open', { project, address: 'http://192.0.2.1/' })
      await expect(page.locator(`[data-page="${made.id}"]`).getByText('It is a plain http site')).toBeVisible({ timeout: 20_000 })
      await owner.call('browser.close', { page: made.id })
    }
    expect(blocked).toEqual([])
  })
}

test('from elsewhere the settings end in a command, and copying works over plain HTTP', async ({ browser }) => {
  const { page } = await comeIn(browser, plain())
  await page.goto(`${plain()}/settings/network`)
  await page.getByLabel('Allowed IPs').fill('10.0.0.0/8')
  await page.getByRole('button', { name: 'Save' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('aloft remote set --allow 10.0.0.0/8')).toBeVisible()
  await dialog.getByRole('button', { name: /^Copy/ }).click()
  await expect(dialog.getByRole('button', { name: /^Cop/ })).toContainText('Copied')
  expect((await owner.call('network.get', {})).settings.allow).toBe('')
})

test('a new client is announced here, and Remove ends it', async ({ browser, context, page: here }) => {
  await signInTrusted(context, here, daemon)
  await showProject(here, daemon, project)
  for (const d of (await owner.call('state.sync', {})).access!.devices) if (d.announced) await owner.call('access.deviceSeen', { device: d.id })
  const { page: far } = await comeIn(browser, plain())
  const card = here.getByRole('region', { name: 'New clients' })
  await expect(card).toContainText('New client:')
  await expect(far.getByRole('region', { name: 'New clients' }), 'not in its own window').toHaveCount(0)
  await card.getByRole('button', { name: 'Remove' }).click()
  await expect(far.getByRole('heading', { name: 'Not allowed' })).toBeVisible()
  await expect(card).toHaveCount(0)
  await far.reload()
  await expect(far.getByRole('heading', { name: 'Not allowed' })).toBeVisible()
})

test('Reset to localhost only asks first elsewhere, and ends that connection', async ({ browser, context, page: here }) => {
  await signInTrusted(context, here, daemon)
  const { page: far } = await comeIn(browser, plain())
  await far.goto(`${plain()}/settings/network`)
  await far.getByRole('button', { name: 'Reset to localhost only' }).click()
  await far.getByRole('dialog').getByRole('button', { name: 'Reset' }).click()
  await expect.poll(async () => (await owner.call('network.get', {})).settings.publicUrl).toBe('')
  await expect.poll(() => far.request.get(`${plain()}/`).then((r) => r.status()), { message: 'the name is no longer let in' }).toBeGreaterThanOrEqual(400)
  await here.reload()
  await expect(here.getByRole('banner')).toBeVisible()
})
