// A press in a plugin's page is the person's, by mouse, finger or key, each time they come back to it (ADRs 0032, 0063, 0067): the page
// keeps the keys, is never paused, and its click counts. Where a page's frame is in a process of its own (Chrome; the project
// `isolated`), and for a finger everywhere, this window sees no pointer over the frame. A page that takes the keys without a press gets
// none that are typed elsewhere.

import { existsSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { catTo, ctrlKeysEverywhere, freshProject, open } from './goals/layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, probeOk, shown, showProject, signInTrusted, untilReady } from './goals/plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let typed: string
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  ctrlKeysEverywhere(daemon)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installTestPlugins(daemon, [project])
  typed = `${daemon.home}/harbor/typed.txt`
  await open(owner, project, 'typing', { launch: catTo(typed) })
  await expect.poll(() => existsSync(typed)).toBe(true)
})
test.afterAll(async () => {
  await daemon?.stop()
})

const terminal = (page: Page) => page.locator('.xterm').first()
const terminalGot = () => readFileSync(typed, 'utf8')

type By = 'mouse' | 'finger'
const press = (by: By, what: Locator) => (by === 'finger' ? what.tap() : what.click())
/** The press alone: Playwright's own click looks at the page after it, which the browser takes for one more act of the person's. */
async function pressOnly(page: Page, by: By, what: Locator) {
  const b = (await what.boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2]
  await (by === 'finger' ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
}

async function withPage(browser: Browser, hasTouch: boolean, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ hasTouch, viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  try {
    // Playwright starts its browsers with popups let through: here one opens as for a person, only while the browser speaks of an act.
    await page.addInitScript(() => {
      const real = window.open.bind(window)
      window.open = (...args) => (navigator.userActivation.isActive ? real(...args) : null)
    })
    await signInTrusted(context, page, daemon)
    await showProject(page, daemon, project)
    await run(page)
  } finally {
    await context.close()
  }
}

for (const by of ['mouse', 'finger'] as const) {
  test(`${by}: a page pressed again and again, between typing in a terminal, keeps its presses and is not paused`, async ({ browser }) => {
    const zone = await openView(owner, project, 'zone', `press-${by}`)
    await withPage(browser, by === 'finger', async (page) => {
      const v = await untilReady(page, zone)
      await page.getByRole('tab', { name: 'typing' }).click()
      for (let i = 1; i <= 3; i++) {
        await press(by, terminal(page))
        await page.keyboard.type(`${by} ${i}`)
        await page.keyboard.press('Enter')
        await expect.poll(terminalGot).toContain(`${by} ${i}\r`)
        await press(by, v.page.getByLabel('Link'))
        await expect(v.page.getByLabel('Link')).toBeFocused()
        await page.keyboard.type(String(i))
        await expect(v.page.getByLabel('Link')).toHaveValue(new RegExp(`${i}`))
      }
      // From the terminal straight to a button whose click is handed on (ADR 0063): refused without a person's click.
      await press(by, terminal(page))
      await press(by, v.page.getByRole('button', { name: 'Provider to the front' }))
      await expect(shown(v.page, 'Handed on')).toHaveText(/^1 (opened|revealed)$/)
      await expect(v.state).toHaveAttribute('data-view-state', 'ready')
      await expect(page.getByText(/page was paused|without a click/)).toHaveCount(0)
    })
    await probeOk(owner, project, ['close-view', `press-${by}`])
  })

  test(`${by}: a page that takes the keys by itself gets none that are typed in a terminal`, async ({ browser }) => {
    const key = `grab-${by}`
    const zone = await openView(owner, project, 'zone', key, ['params={"grabFocus":"later"}'])
    await withPage(browser, by === 'finger', async (page) => {
      const v = await untilReady(page, zone)
      await page.getByRole('tab', { name: 'typing' }).click()
      // Chrome since 159 gives a page no keys without a press in it: there it never gets one. Elsewhere it is undone, and paused.
      const refused = await page.evaluate(() => {
        const d = document as unknown as Partial<Record<'permissionsPolicy' | 'featurePolicy', { features(): string[] }>>
        return (d.permissionsPolicy ?? d.featurePolicy)?.features().includes('focus-without-user-activation') ?? false
      })
      const from = terminalGot().length
      // What looking at the pages gave them is over: only the person's own acts count from here.
      await page.waitForTimeout(5100)
      await pressOnly(page, by, terminal(page))
      await page.keyboard.type('before ', { delay: 60 })
      // The page starts to ask for the keys, ten times a second, in the middle of the typing.
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.keyboard.type('0123456789abcdefghij', { delay: 60 })
      await page.keyboard.type(' after', { delay: 60 })
      await expect(v.state).toHaveAttribute('data-view-state', refused ? 'ready' : 'paused')
      const got = terminalGot().slice(from)
      expect(got).toMatch(/^before .* after$/)
      // The key typed between a grab and its undoing may go to the page, twice in one load (ADR 0032).
      expect(got.length, got).toBeGreaterThanOrEqual('before 0123456789abcdefghij after'.length - (refused ? 0 : 2))
    })
    await probeOk(owner, project, ['close-view', key])
  })
}

test.describe('a link that a plugin’s backend opens a moment after the person’s press', () => {
  // The browser opens it for the act alone, which the window must not have used up meanwhile.
  let server: Server
  let landing: string
  test.beforeAll(async () => {
    server = createServer((_req, res) => res.end('<!doctype html><title>Landing</title><p>landed</p>'))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    landing = `http://127.0.0.1:${(server.address() as AddressInfo).port}/landing`
  })
  test.afterAll(() => server?.close())

  const opens = async (page: Page, act: () => Promise<void>) => {
    const popup = page.context().waitForEvent('page', { timeout: 5000 })
    await act()
    await expect(await popup).toHaveURL(landing)
    await (await popup).close()
  }

  for (const by of ['mouse', 'finger'] as const)
    test(`${by}: a plugin’s button, while the keys are in a terminal`, async ({ browser }) => {
      const zone = await openView(owner, project, 'zone', `link-${by}`)
      await withPage(browser, by === 'finger', async (page) => {
        await untilReady(page, zone)
        await page.getByRole('tab', { name: 'typing' }).click()
        const button = page.locator('[data-action="test.runtime/ping"]').first()
        await expect(button).toBeVisible()
        await probeOk(owner, project, ['press-opens', 'ping', landing, '400'])
        await page.waitForTimeout(5100)
        await pressOnly(page, by, terminal(page))
        await page.keyboard.type('x')
        await opens(page, () => pressOnly(page, by, button))
      })
      await probeOk(owner, project, ['close-view', `link-${by}`])
    })

  test('Enter on a plugin’s row in the palette', async ({ browser }) => {
    const zone = await openView(owner, project, 'zone', 'link-row')
    await withPage(browser, false, async (page) => {
      await untilReady(page, zone)
      await page.getByRole('tab', { name: 'typing' }).click()
      await terminal(page).click()
      await probeOk(owner, project, ['press-opens', 'open-panel', landing, '400'])
      await page.keyboard.press('Control+Alt+Shift+KeyP')
      await page.getByRole('combobox', { name: 'Command' }).fill('probe panel')
      await page.waitForTimeout(5100)
      // The key alone, and the terminal has the keys again before the link comes.
      await opens(page, () => page.keyboard.press('Enter'))
    })
    await probeOk(owner, project, ['close-view', 'link-row'])
  })

  test('a button in the plugin’s page, the person back in the terminal before it opens', async ({ browser }) => {
    const zone = await openView(owner, project, 'zone', 'link-late')
    await withPage(browser, false, async (page) => {
      const v = await untilReady(page, zone)
      await page.getByRole('tab', { name: 'typing' }).click()
      await v.page.getByLabel('Link').click()
      await v.page.getByLabel('Link').fill(landing)
      const [button, back] = [v.page.getByRole('button', { name: 'Late link' }), terminal(page)]
      await button.scrollIntoViewIfNeeded()
      const b = (await button.boundingBox())!
      const t = (await back.boundingBox())!
      await page.waitForTimeout(5100)
      await opens(page, async () => {
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
        await page.waitForTimeout(100)
        await page.mouse.click(t.x + t.width / 2, t.y + t.height / 2)
        await page.keyboard.type('on')
      })
    })
    await probeOk(owner, project, ['close-view', 'link-late'])
  })
})

test('a key: Enter on a button in the page is a click of the person’s, each time', async ({ browser }) => {
  const zone = await openView(owner, project, 'zone', 'by-key')
  await withPage(browser, false, async (page) => {
    const v = await untilReady(page, zone)
    // A person's way into the page first: a field focused by a script is the page taking the keys.
    await v.page.getByLabel('Link').click()
    for (let i = 1; i <= 2; i++) {
      await v.page.getByRole('button', { name: 'Provider to the front' }).press('Enter')
      await expect(shown(v.page, 'Handed on')).toHaveText(new RegExp(`^${i} (opened|revealed)$`))
    }
    await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  })
  await probeOk(owner, project, ['close-view', 'by-key'])
})
