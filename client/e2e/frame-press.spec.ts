// A press in a plugin's page is the person's, by mouse, finger or key, each time they come back to it (ADRs 0032, 0063, 0067): the page
// keeps the keys, is never paused, and its click counts. Where a page's frame is in a process of its own (Chrome; the project
// `isolated`), and for a finger everywhere, this window sees no pointer over the frame. A page that takes the keys without a press gets
// none that are typed elsewhere.

import { existsSync, readFileSync } from 'node:fs'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { catTo, freshProject, open } from './goals/layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, probeOk, shown, showProject, signInTrusted, untilReady, viewFrame } from './goals/plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let typed: string
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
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
    const zone = await openView(owner, project, 'zone', key, ['params={"grabFocus":true}'])
    await withPage(browser, by === 'finger', async (page) => {
      const v = viewFrame(page, zone)
      await page.getByRole('tab', { name: 'typing' }).click()
      await press(by, terminal(page))
      await expect(v.state).toHaveAttribute('data-view-state', /ready|paused/)
      // Longer than the browser speaks of an act, with the page asking for the keys ten times a second.
      await page.waitForTimeout(1500)
      await pressOnly(page, by, terminal(page))
      // A page that got in between is out by now: what is typed in that moment may be lost (ADR 0032).
      await page.waitForTimeout(300)
      await page.keyboard.type(`all of it, by ${by}`, { delay: 60 })
      await page.keyboard.press('Enter')
      await expect.poll(terminalGot).toContain(`all of it, by ${by}\r`)
    })
    await probeOk(owner, project, ['close-view', key])
  })
}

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
