// The desktop smoke for plugin views: the test plugin's panel shows in a project window; a plugin frame that tries to
// go to another address never reaches it, and the view says its page left; a link from the page goes
// to the system's browser through the bridge; inside a view there is no bridge at all. Adding a plugin from a folder
// in a window asks the system's own dialog first (ADR 0023), and the folder comes from the system's picker.

import { cpSync, mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { expect, test, type ElectronApplication, type FrameLocator, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import {
  answerDialogs,
  asked,
  daemon,
  exited,
  freePort,
  launch,
  opened,
  sandbox,
  shell,
  stubExternal,
  windowAt,
  type Sandbox,
} from './fixture.ts'

const PLUGINS = resolve(import.meta.dirname, '../../plugins')
const KNOBS = { idleMs: 3_000, backoffMs: [200, 400, 800], stopGraceMs: 2_000, readyMs: 10_000 }

type Ready = { sb: Sandbox; port: number; app: ElectronApplication; page: Page; local: Client; project: string; done(): Promise<void> }

/** A daemon with the test plugins linked by the local shell, the panel open in the right zone, and the app's window
 * on the project. */
async function ready(): Promise<Ready & { placement: number }> {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port, ['--plugin-test', JSON.stringify(KNOBS)])
  const local = await shell(sb)
  const folder = join(sb.home, 'harbor')
  mkdirSync(folder, { recursive: true })
  const project = (await local.call('project.add', { folder })).id
  const link = async (name: string) => {
    const dir = join(sb.home, 'plugins', name)
    cpSync(join(PLUGINS, name), dir, { recursive: true })
    const staged = await local.call('plugin.link', { path: dir })
    await local.call('plugin.approve', { stage: staged.stage, enableIn: project })
  }
  await link('test.provider')
  await link('test.runtime')
  const r = await local.call('command.run', { run: 1, name: 'probe', argv: ['open-view', 'zone', 'desk'], cwd: folder })
  const answer = JSON.parse(Buffer.from(r.stdout, 'base64').toString('utf8')) as { ok: boolean; placement?: number }
  expect(answer.ok).toBe(true)
  const placement =
    answer.placement ??
    (await local.call('state.sync', {})).views!.find((v) => v.plugin === 'test.runtime')!.placement
  const app = await launch(sb)
  await stubExternal(app)
  const page = await windowAt(app, `http://localhost:${port}/`)
  await page.goto(`http://localhost:${port}/p/${project}`)
  return {
    sb,
    port,
    app,
    page,
    local,
    project,
    placement,
    done: async () => {
      local.close()
      await app.close().catch(() => {})
      d.stdin?.end()
      await exited(d)
      sb.done()
    },
  }
}

/** A view's box (`data-placement`), the element that says its state (`data-view-state`, the frame's body inside the
 * box), and its page. */
function view(page: Page, placement: number): { box: Locator; state: Locator; page: FrameLocator } {
  const box = page.locator(`[data-placement="${placement}"]`)
  const state = box.locator('xpath=self::*[@data-view-state]').or(box.locator('[data-view-state]')).first()
  return { box, state, page: box.locator('xpath=self::iframe').or(box.locator('iframe')).first().contentFrame() }
}
const out = (f: FrameLocator, label: string) => f.getByLabel(label, { exact: true })

let server: Server
let landing: string
/** Requests that reached the landing page: a page that left for it would be one. */
let landed = 0
test.beforeAll(async () => {
  server = createServer((_q, res) => {
    landed += 1
    res.end('landed')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  landing = `http://127.0.0.1:${(server.address() as AddressInfo).port}/landing`
})
test.afterAll(() => server?.close())

test('a view shows in a window; its frame cannot navigate away; links go through the bridge; no bridge inside', async () => {
  const r = await ready()
  try {
    const v = view(r.page, r.placement)
    await expect(v.state).toHaveAttribute('data-view-state', 'ready')
    await expect(out(v.page, 'Host')).toHaveText('zone')
    const iframe = v.box.locator('xpath=self::iframe').or(v.box.locator('iframe')).first()
    const src = await iframe.getAttribute('src')
    expect(src).toMatch(/\/v\/[^/]+\/test\.runtime@/)

    // No bridge inside a view, and the parent's is out of reach (an opaque origin).
    const bridge = await v.page.locator('body').evaluate(() => {
      let parentBridge: string
      try {
        parentBridge = typeof (parent as unknown as { agentloft?: unknown }).agentloft
      } catch {
        parentBridge = 'closed'
      }
      return { own: typeof (window as unknown as { agentloft?: unknown }).agentloft, parentBridge }
    })
    expect(bridge).toEqual({ own: 'undefined', parentBridge: 'closed' })

    // A link after a click goes to the system's browser, through the bridge, and nowhere in the app.
    // A person clicks the field first: a page field focused with no click is the page taking the keys.
    await v.page.getByLabel('Link').click()
    await v.page.getByLabel('Link').fill(landing)
    await v.page.getByRole('button', { name: 'Open link' }).click()
    await expect.poll(() => opened(r.app)).toContain(landing)
    expect(r.app.windows().some((w) => w.url().startsWith(landing))).toBe(false)

    // The page tries to go to another address: it never gets there (nothing reaches the landing page, in the frame or
    // in a window), and the view says its page is gone.
    const before = landed
    await v.page.locator('body').evaluate((_b, to) => void (location.href = to), landing)
    await expect(v.state).toHaveAttribute('data-view-state', 'left')
    expect(landed).toBe(before)
    expect(r.app.windows().some((w) => w.url().startsWith(landing))).toBe(false)
  } finally {
    await r.done()
  }
})

test('adding from a folder in a window asks the system first, with the folder from its picker', async () => {
  const r = await ready()
  try {
    const dir = join(r.sb.home, 'plugins', 'test.hidden')
    cpSync(join(PLUGINS, 'test.hidden'), dir, { recursive: true })
    await r.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog
    }, dir)
    await answerDialogs(r.app, 'yes')
    await r.page.goto(`http://localhost:${r.port}/settings/plugins`)
    await r.page.getByRole('button', { name: /^Add/ }).click()
    await r.page.getByRole('menuitem', { name: /From a folder/ }).click()
    const pick = r.page.getByRole('dialog', { name: 'Add a plugin from a folder' })
    await pick.getByRole('button', { name: 'Choose…' }).click()
    await expect(pick.getByLabel('Folder on this computer')).toHaveValue(dir)
    await pick.getByRole('button', { name: 'Read the folder' }).click()
    const approve = r.page.getByRole('dialog', { name: 'Add Test hidden from a folder?' })
    await approve.getByRole('button', { name: 'Add and turn on' }).click()
    // The system's own dialog was asked, naming the plugin; then it installed.
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    const [q] = await asked(r.app)
    expect(`${q!.message} ${q!.detail}`).toContain('Test hidden')
    await expect
      .poll(async () => (await r.local.call('plugin.list', {})).plugins.some((p) => p.id === 'test.hidden'))
      .toBe(true)
  } finally {
    await r.done()
  }
})
