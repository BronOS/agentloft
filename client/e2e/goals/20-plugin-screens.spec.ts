// Goal 20: the plugin screens. On this machine's own window (the trusted device) a plugin is added from a folder after
// core's dialog shows its permissions in plain words (the daemon's words, `run` first), then the next step and the
// check that it works; another owner device sees "From a folder…" disabled. A plugin installs from a git tag, the
// dialog naming the commit. A setting per project and a secret are kept, and a folder from settings becomes a grant
// only after its own dialog. A widening update of a linked plugin asks again; a narrowing does not. Discover lists the
// index's entry and hides one that needs a newer agentloft.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Locator, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, test } from './helpers.ts'
import { freshProject, menu } from './layout-helpers.ts'
import {
  commitOf,
  copyPlugin,
  gitPlugin,
  HIDDEN,
  indexRepo,
  pluginDaemon,
  probe,
  probeOk,
  PROVIDER,
  RUNTIME,
  signInTrusted,
} from './plugin-helpers.ts'

test.describe.configure({ mode: 'serial' })

let daemon: Daemon
let owner: Client
let harbor: ProjectId
let tidepool: ProjectId
let outside: string
let runtimeDir: string
test.beforeAll(async () => {
  // The index exists before the daemon starts: its address is a knob of the start.
  outside = mkdtempSync('/tmp/al-e2e-repos-')
  const hidden = gitPlugin(outside, 'test.hidden', 'v1.0.0')
  const index = indexRepo(outside, [
    {
      id: 'test.hidden',
      name: 'Test hidden',
      description: 'From the test index.',
      repo: hidden,
      tag: 'v1.0.0',
      version: '1.0.0',
      sdk: '^1.0',
    },
    {
      id: 'test.future',
      name: 'Test future',
      description: 'Needs an SDK this agentloft does not have.',
      repo: hidden,
      tag: 'v1.0.0',
      version: '9.0.0',
      sdk: '^2.0',
    },
  ])
  daemon = await pluginDaemon({ indexUrl: index })
  owner = await daemon.trusted()
  harbor = (await freshProject(daemon, owner, 'harbor', 1)).project
  tidepool = (await freshProject(daemon, owner, 'tidepool', 1)).project
  runtimeDir = copyPlugin(daemon, 'test.runtime')
})
test.afterAll(async () => {
  await daemon?.stop()
  if (outside) rmSync(outside, { recursive: true, force: true })
})

async function plugins(page: Page) {
  await page.goto(`${daemon.url}/settings/plugins`)
  await expect(page.getByRole('heading', { level: 1, name: 'Plugins' })).toBeVisible()
}
async function addMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^Add/ }).click()
  const m = menu(page)
  await expect(m).toBeVisible()
  return m
}
/** A plugin's own settings page, from its row on Plugins › Installed (the project last shown is the one it shows). */
async function pluginPage(page: Page, name: string) {
  await plugins(page)
  await page.getByText(name, { exact: true }).locator('xpath=ancestor::*[.//a][1]').getByRole('link', { name: /Settings/ }).click()
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
}
/** The words of a staged plugin, as the daemon gives them, in its order. */
function wordsOf(permissions: { text: unknown }[]): string[] {
  const flat = (t: unknown): string =>
    typeof t === 'string' ? t : Array.isArray(t) ? t.map(flat).join('') : t && typeof t === 'object' && 'code' in t ? String((t as { code: unknown }).code) : ''
  return permissions.map((p) => flat(p.text).replace(/\s+/g, ' ').trim())
}

test('another owner device sees "From a folder…" disabled, with the reason', async ({ page }) => {
  await signIn(page, daemon)
  await plugins(page)
  const m = await addMenu(page)
  const item = m.getByRole('menuitem', { name: /From a folder/ })
  await expect(item).toBeDisabled()
  await expect(item).toContainText('In the desktop app, or aloft plugin link')
})

test('add from a folder: the daemon’s words, run first; then the next step and the check', async ({ context, page }) => {
  // The words the daemon generates for this manifest, for comparison (a stage of its own, discarded).
  const staged = await owner.call('plugin.link', { path: runtimeDir })
  const words = wordsOf(staged.permissions)
  await owner.call('plugin.discard', { stage: staged.stage })
  expect(words.length).toBeGreaterThan(3)
  expect(words[0]).toMatch(/git|terminal/i)

  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${harbor}`)
  await plugins(page)
  const m = await addMenu(page)
  await m.getByRole('menuitem', { name: /From a folder/ }).click()
  const pick = page.getByRole('dialog', { name: 'Add a plugin from a folder' })
  await pick.getByLabel('Folder on this computer').fill(runtimeDir)
  await pick.getByRole('button', { name: 'Read the folder' }).click()

  const approve = page.getByRole('dialog', { name: 'Add Test runtime from a folder?' })
  await expect(approve).toBeVisible()
  // Every line the daemon wrote, in its order, and no line of the client's own.
  const items = approve.getByRole('listitem')
  await expect(items).toHaveCount(words.length)
  for (const [i, w] of words.entries()) await expect(items.nth(i)).toContainText(w)
  // Armed after about a second: a stray Enter does not install.
  const add = approve.getByRole('button', { name: 'Add and turn on' })
  await expect(add).toBeEnabled()
  await add.click()

  // The next step says where it is on: "Installed", or for a folder "added" (the mock-up's own words for each).
  await expect(page.getByText(/(Installed|added) and turned on in harbor/).first()).toBeVisible()
  await page.getByRole('button', { name: 'Run the check' }).click()
  await expect(page.getByText('The probe answers.')).toBeVisible()
  // On in harbor only (a new project starts with no plugin on).
  const listed = (await owner.call('plugin.list', {})).plugins.find((p) => p.id === RUNTIME)!
  expect(listed).toBeTruthy()
  expect((await probeOk(owner, harbor, ['who'])).project?.id).toBe(harbor)
  await expect(owner.call('command.run', { run: 9_001, name: 'probe', argv: ['who'], cwd: '/', project: tidepool })).rejects.toMatchObject({
    code: 'refused',
  })
})

test('from a git tag: the commit is shown, and that is what installs', async ({ context, page }) => {
  const url = gitPlugin(daemon.home, 'test.provider', 'v1.0.0')
  const commit = commitOf(url, 'v1.0.0')
  await signInTrusted(context, page, daemon)
  await plugins(page)
  const m = await addMenu(page)
  await m.getByRole('menuitem', { name: /From a git URL/ }).click()
  const dlg = page.getByRole('dialog', { name: 'Add a plugin from git' })
  await dlg.getByLabel('Repository').fill(url)
  await dlg.getByLabel('Tag').fill('v1.0.0')
  await dlg.getByRole('button', { name: 'Fetch' }).click()
  // The commit is shown (short, and again in the fetched summary): at least once.
  await expect(dlg.getByText(commit.slice(0, 7)).first()).toBeVisible()
  await dlg.getByRole('button', { name: 'Next' }).click()

  const approve = page.getByRole('dialog', { name: 'Install Test provider?' })
  await expect(approve).toBeVisible()
  await expect(approve.getByText(commit.slice(0, 7))).toBeVisible()
  await approve.getByRole('button', { name: 'Install and turn on' }).click()
  await expect
    .poll(async () => (await owner.call('plugin.list', {})).plugins.find((p) => p.id === PROVIDER)?.version)
    .toBe('1.0.0')
  // The runtime now reaches the provider's service from its project.
  await owner.call('plugin.enable', { plugin: PROVIDER, project: harbor, on: true })
  const echoed = await probeOk(owner, harbor, ['service', 'echo', '{"n":7}'])
  expect(echoed.result.args).toEqual({ n: 7 })
  expect(echoed.result.from.principal).toMatchObject({ kind: 'plugin', plugin: RUNTIME })
})

test('a setting per project and a secret', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${harbor}`)
  await pluginPage(page, 'Test runtime')

  // Greeting: this project's own value over the all-projects one.
  await page.getByRole('button', { name: 'Set for harbor only' }).click()
  const greeting = page.getByLabel('Greeting')
  await greeting.fill('ahoy')
  await greeting.press('Tab')
  await expect.poll(async () => (await probeOk(owner, harbor, ['setting', 'greeting'])).value).toBe('ahoy')
  await owner.call('plugin.enable', { plugin: RUNTIME, project: tidepool, on: true })
  expect((await probeOk(owner, tidepool, ['setting', 'greeting'])).value).toBe('hello')

  // The token: kept, readable by the plugin, never shown back.
  const token = page.getByLabel('Token')
  await token.fill('s3cret-token-value')
  // A secret saves by its own button, never by leaving the field.
  await token.locator('xpath=following-sibling::button[1]').or(page.getByRole('button', { name: 'Save', exact: true })).first().click()
  await expect.poll(async () => (await probeOk(owner, harbor, ['setting', 'token'])).set).toBe(true)
  const got = await owner.call('plugin.settings.get', { plugin: RUNTIME, project: harbor })
  // A secret answers only that it is set, never its value; the per-project value is this project's.
  expect(JSON.stringify(got)).not.toContain('s3cret-token-value')
  const field = (key: string) => got.fields.find((f) => f.key === key)
  expect(field('token')).toMatchObject({ set: true })
  expect(field('token')?.value).toBeUndefined()
  expect(field('greeting')).toMatchObject({ value: 'ahoy', perProject: true })
  await page.reload()
  await expect(page.getByText('s3cret-token-value')).toHaveCount(0)
})

test('a folder from settings is a grant only after its own dialog', async ({ context, page }) => {
  const exportDir = join(daemon.home, 'exports')
  mkdirSync(exportDir, { recursive: true })
  // Before: no grant, so no root.
  expect((await probe(owner, harbor, ['write-setting', 'exportDir', 'out.txt', 'early'])).ok).toBe(false)

  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${harbor}`)
  await pluginPage(page, 'Test runtime')
  const field = page.getByLabel('Export folder')
  await field.fill(exportDir)
  await page.getByRole('button', { name: 'Save…' }).click()
  const ask = page.getByRole('dialog', { name: /Let Test runtime use/ })
  await expect(ask).toBeVisible()
  await expect(ask).toContainText(exportDir)
  await ask.getByRole('button', { name: 'Allow and save' }).click()
  await expect(ask).toBeHidden()
  await expect.poll(async () => (await probeOk(owner, harbor, ['write-setting', 'exportDir', 'out.txt', 'exported'])).ok).toBe(true)
  expect(readFileSync(join(exportDir, 'out.txt'), 'utf8')).toBe('exported')
})

test('a widening update of a linked plugin asks again; a narrowing does not', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const manifest = join(runtimeDir, 'plugin.json')
  const original = readFileSync(manifest, 'utf8')
  const m = JSON.parse(original)

  // Widening: one more host. Restart reads the folder again (a linked plugin is never watched).
  m.version = '1.0.1'
  m.capabilities.net = [...m.capabilities.net, 'api.example.com']
  writeFileSync(manifest, JSON.stringify(m, null, 2))
  await owner.call('plugin.restart', { plugin: RUNTIME })
  // Restart reads the folder again, running or not, and finds it asks for more.
  await expect
    .poll(async () => (await owner.call('plugin.list', {})).plugins.find((p) => p.id === RUNTIME)!.state, { message: 'it waits for approval' })
    .toBe('needsApproval')
  await plugins(page)
  // A re-read folder that asks for more waits for approval ("Review…"); an update beside a running version says
  // "Review the update…". Either opens the same approval.
  await page.getByRole('button', { name: /^Review( the update)?…$/ }).click()
  const widen = page.getByRole('dialog', { name: /Update Test runtime/ })
  await expect(widen).toBeVisible()
  await expect(widen.getByText('api.example.com')).toBeVisible()
  // Until approved, the old version runs.
  expect((await owner.call('plugin.list', {})).plugins.find((p) => p.id === RUNTIME)!.version).toBe('1.0.0')
  await widen.getByRole('button', { name: 'Update' }).click()
  await expect
    .poll(async () => (await owner.call('plugin.list', {})).plugins.find((p) => p.id === RUNTIME)!.version)
    .toBe('1.0.1')

  // Narrowing: links.open goes; no question, the new manifest applies at the next start.
  m.version = '1.0.2'
  m.capabilities.protocol = m.capabilities.protocol.filter((x: string) => x !== 'links.open')
  writeFileSync(manifest, JSON.stringify(m, null, 2))
  await owner.call('plugin.restart', { plugin: RUNTIME })
  await expect
    .poll(async () => (await owner.call('plugin.list', {})).plugins.find((p) => p.id === RUNTIME)!.version)
    .toBe('1.0.2')
  await plugins(page)
  await expect(page.getByRole('button', { name: /^Review( the update)?…$/ })).toHaveCount(0)
  expect((await probe(owner, harbor, ['link', 'http://127.0.0.1:9/x'])).error?.code).toBe('refused')
  writeFileSync(manifest, original)
})

test('Discover lists the index entry, hides the one needing a newer agentloft, and installs', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${harbor}`)
  await page.goto(`${daemon.url}/settings/plugins/discover`)
  await expect(page.getByRole('button', { name: /Test hidden/ })).toBeVisible()
  // No card for it; the line below names it ("Test future needs …"), as the mock-up's note does.
  await expect(page.getByRole('button', { name: /Test future/ })).toHaveCount(0)
  await expect(page.getByText(/1 plugin is hidden because it needs a newer agentloft/)).toBeVisible()

  await page.getByRole('button', { name: /Test hidden/ }).click()
  await page.getByRole('button', { name: 'Install' }).click()
  const approve = page.getByRole('dialog', { name: 'Install Test hidden?' })
  await expect(approve).toBeVisible()
  await approve.getByRole('button', { name: 'Install and turn on' }).click()
  await expect.poll(async () => (await owner.call('plugin.list', {})).plugins.some((p) => p.id === HIDDEN)).toBe(true)
})
