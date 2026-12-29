// A file a plugin keeps itself, open in a window (ADR 0070): it opens with what the person chose for its kind, says whose it
// is, and is saved back to the plugin alone. Nothing of it is on the disk, in the browser's storage, or for anybody but the
// person in a window. The plugin here keeps its files as base64, so that any plain text found is agentloft's.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { PluginInfo } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { savedIn, side, text } from './goals/files-helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, tabMenu, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove } from './goals/plugin-helpers.ts'
import { joinAsGuest, paneOf, signIn } from './pages.ts'

test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let daemon: Daemon
let out = ''
let box: PluginInfo | null = null
test.beforeAll(async () => {
  out = mkdtempSync('/tmp/al-e2e-own-')
  daemon = await startDaemon({ keepStderr: true, plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
  await (await daemon.owner()).call('plugin.enable', { plugin: 'agentloft.files', project: null, on: false })
})
test.afterAll(async () => {
  await daemon?.stop()
  if (out) rmSync(out, { recursive: true, force: true })
})

const PAGE = `<!doctype html><html lang="en"><head><title>Box</title><link rel="stylesheet" href="/sdk/1/al.css">
<script type="module" src="page.js"></script></head><body><main>
<p>${['key', 'dump', 'fixed', 'gone', 'over', 'copy'].map((b) => `<button type="button">${b}</button>`).join(' ')}</p>
<output aria-label="Said">none</output></main></body></html>`
const SCRIPT = `import { view } from '/sdk/1/view.js'
await view.ready
const said = document.querySelector('output')
view.onMessage((m) => (said.textContent = m.said))
for (const b of document.querySelectorAll('button')) b.addEventListener('click', () => {
  said.textContent = '…'
  void view.post(b.textContent)
})
said.textContent = 'ready'
`
const MAIN = `import { AgentloftError, definePlugin } from 'agentloft:plugin'
const utf8 = (s) => new TextEncoder().encode(s)
const no = (reason) => new AgentloftError('refused', 'SAID-BY-THE-PLUGIN', { reason })
export default definePlugin({
  async activate(ctx) {
    const at = async (key) => (await ctx.storage.app.get(key))?.value
    const keep = (key, name, bytes, rev, write = true) => ctx.storage.app.set(key, { name, b64: bytes.toBase64(), rev, write })
    if (!(await at('key'))) {
      await keep('key', 'server.pem', utf8('OWN-FIRST\\r\\nline two\\r\\n'), 1)
      await keep('dump', 'db.dump', new Uint8Array(600000).map((_, i) => i % 251), 1)
      await keep('fixed', 'fixed.txt', utf8('OWN-FIXED\\n'), 1, false)
    }
    const get = async (key) => {
      const value = await at(key)
      if (!value) throw no('notFound')
      return value
    }
    const is = (f) => ({ name: f.name, within: 'Staging', size: Uint8Array.fromBase64(f.b64).length, revision: 'r' + f.rev, write: f.write })
    ctx.files.provideOwn({
      stat: async (key) => is(await get(key)),
      read: async (key, { at, length, revision }) => {
        const f = await get(key)
        if (revision !== 'r' + f.rev) throw no('stale')
        return Uint8Array.fromBase64(f.b64).slice(at, at + length)
      },
      write: async (key, bytes, { revision }) => {
        const f = await get(key)
        if (revision !== 'r' + f.rev) throw no('stale')
        await keep(key, f.name, bytes, f.rev + 1)
        return is(await get(key))
      },
    })
    ctx.commands.register('box', async (call) => {
      const [verb, key, words] = call.argv
      if (verb === 'show') await ctx.views.open({ view: 'box', host: 'zone', key: 'box', project: call.from.project })
      if (verb === 'text') return { code: 0, stdout: JSON.stringify(new TextDecoder().decode(Uint8Array.fromBase64((await get(key)).b64))) }
      if (verb === 'change') {
        const f = await get(key)
        await keep(key, f.name, utf8(words), f.rev + 1)
        await ctx.files.ownChanged(key)
      }
      if (verb === 'drop') {
        await ctx.storage.app.delete(key)
        await ctx.files.ownChanged(key)
      }
      return { code: 0 }
    })
    ctx.views.onMessage('box', async (key, instance) => {
      try {
        if (key === 'copy') await ctx.files.saveOwn('fixed', { project: instance.from.project })
        else await ctx.files.openOwn(key === 'over' ? 'key' : key, { project: instance.from.project, ...(key === 'over' ? { place: 'overlay' } : { keep: true }) })
        await instance.post({ said: 'opened' })
      } catch (e) {
        await instance.post({ said: 'refused ' + e.code + ' ' + e.reason })
      }
    })
  },
})
`

function plugin(): string {
  const dir = join(daemon.home, 'plugins', 'box')
  mkdirSync(join(dir, 'page'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.box', name: 'Test box', version: '1.0.0', sdk: '^1.0', scope: 'app', main: 'main.js', description: 'Keeps files.',
    contributes: {
      views: [{ id: 'box', page: 'page/index.html', title: 'Test box', hosts: ['zone'], zone: 'right' }],
      commands: [{ name: 'box', summary: 'The box' }],
    },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'page/index.html'), PAGE)
  writeFileSync(join(dir, 'page/page.js'), SCRIPT)
  writeFileSync(join(dir, 'main.js'), MAIN)
  return dir
}

let n = 0
async function at(page: Page) {
  const owner = await daemon.owner()
  const { project: id } = await freshProject(daemon, owner, `own${++n}`, 0)
  await open(owner, id, 'lead')
  if (box) await owner.call('plugin.enable', { plugin: box.id, project: id, on: true })
  else box = await linkAndApprove(daemon, plugin(), [id])
  let run = 0
  const cmd = async (...argv: string[]) => {
    const r = await owner.call('command.run', { run: ++run + n * 1000, name: 'box', argv, cwd: '/', project: id })
    expect(r.code, Buffer.from(r.stderr, 'base64').toString()).toBe(0)
    return Buffer.from(r.stdout, 'base64').toString()
  }
  await cmd('show')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}`)
  await expect(side(page).getByLabel('Said')).toHaveText('ready')
  return { id, owner, cmd }
}

async function press(page: Page, name: string, said = 'opened') {
  await side(page).getByRole('button', { name, exact: true }).click()
  await expect(side(page).getByLabel('Said')).toHaveText(said)
}
const file = (page: Page) => page.locator('.file')
const state = (page: Page) => page.locator('.file output.saved')

async function type(page: Page, words: string) {
  await text(page).locator('.cm-line').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type(words)
}

/** Every file under a folder with these words in it. */
function holding(folder: string, words: string): string[] {
  const all = (readdirSync(folder, { recursive: true }) as string[]).map((f) => join(folder, f))
  return all.filter((f) => statSync(f, { throwIfNoEntry: false })?.isFile() && readFileSync(f).includes(words))
}

/** What the browser keeps of the drafts of files. */
const drafts = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const asked = indexedDB.open('agentloft-files')
        asked.addEventListener('success', () => {
          const db = asked.result
          if (!db.objectStoreNames.contains('drafts')) return resolve('[]')
          const all = db.transaction('drafts').objectStore('drafts').getAll()
          all.addEventListener('success', () => resolve(JSON.stringify(all.result)))
        })
      }),
  )

test('a click opens a file the plugin keeps, in the editor; it is saved back to the plugin, and nothing is on the disk', async ({ page }) => {
  const p = await at(page)
  await press(page, 'key')
  await expect(text(page)).toContainText('OWN-FIRST')
  await expect(file(page).locator('.where')).toHaveText('Test box › Staging › server.pem')
  await expect(topTab(page, 'server.pem')).toBeVisible()
  await type(page, ' OWN-TYPED')
  await expect(state(page)).toHaveText('Editing…')
  await page.waitForTimeout(400)
  expect(await drafts(page)).not.toContain('OWN-')
  await expect(state(page)).toHaveText('Saved')
  // The line ends it had are the ones it has.
  await expect.poll(() => p.cmd('text', 'key')).toBe(JSON.stringify('OWN-FIRST OWN-TYPED\r\nline two\r\n'))
  for (const folder of [daemon.home, daemon.dataDir, daemon.temp]) {
    // The plugin's own code has the first text.
    expect(holding(folder, 'OWN-FIRST').filter((f) => !f.endsWith('main.js'))).toEqual([])
    expect(holding(folder, 'OWN-TYPED')).toEqual([])
  }
  expect(daemon.stderr()).not.toContain('OWN-')
  expect((await new AxeBuilder({ page }).include('.file .fbar').analyze()).violations).toEqual([])
  // Pressed again, it is the same tab.
  await press(page, 'key')
  await expect(topTab(page, 'server.pem')).toHaveCount(1)
})

test('a change by the plugin shows at once, and under typed text the person chooses', async ({ page }) => {
  const p = await at(page)
  await press(page, 'key')
  await expect(text(page)).toBeVisible()
  await p.cmd('change', 'key', 'OWN-OTHER\n')
  await expect(text(page)).toContainText('OWN-OTHER')
  await expect(state(page)).toHaveText('Changed just now')
  await type(page, ' mine')
  await p.cmd('change', 'key', 'OWN-THIRD\n')
  await expect(file(page).getByText('This file was changed elsewhere while you were typing')).toBeVisible()
  await page.getByRole('button', { name: 'Take the saved one' }).click()
  await expect(text(page)).toContainText('OWN-THIRD')
  await p.cmd('drop', 'key')
  await expect(file(page)).toContainText('gone')
  await press(page, 'gone')
  await expect(page.locator('.toasts').first()).toBeVisible()
  expect(await page.locator('body').textContent()).not.toContain('SAID-BY-THE-PLUGIN')
  await p.cmd('change', 'dump', 'x')
})

test('it is saved as a copy, opens with views alone, and has no notes for an agent', async ({ page }) => {
  await at(page)
  await press(page, 'fixed')
  await expect(text(page)).toContainText('OWN-FIXED')
  await expect(file(page)).toContainText('Read only')
  const bar = await savedIn(out, page, () => page.getByRole('button', { name: 'Save a copy of fixed.txt' }).click())
  expect(bar.name).toBe('fixed.txt')
  expect(readFileSync(bar.path, 'utf8')).toBe('OWN-FIXED\n')
  const own = await savedIn(out, page, () => press(page, 'copy'))
  expect(readFileSync(own.path, 'utf8')).toBe('OWN-FIXED\n')
  const menu = await tabMenu(page, 'fixed.txt')
  await expect(menu.getByRole('menuitem', { name: 'Save a copy…' })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Open with…' }).click()
  const ask = page.getByRole('dialog', { name: 'Open fixed.txt with' })
  await expect(ask.getByRole('radio').first()).toBeVisible()
  await expect(ask.getByLabel('Command')).toHaveCount(0)
  await ask.getByText('In an overlay').click()
  await ask.getByRole('button', { name: 'Open', exact: true }).click()
  const over = page.locator('.file').filter({ hasText: 'Move to a tab' })
  await expect(over).toBeVisible()
  await expect(over.getByRole('button', { name: /Send/ })).toHaveCount(0)
})

test('nobody else gets it: not a guest, not a program without a window, not for another plugin', async ({ page, browser }) => {
  const p = await at(page)
  await press(page, 'fixed')
  await expect(text(page)).toContainText('OWN-FIXED')
  const f = paneOf(await p.owner.call('files.open', { project: p.id, path: 'plugin://test.box/fixed' }))
  expect(f.path).toBe('plugin://test.box/fixed/Staging/fixed.txt')
  const { path } = f
  const other = await p.owner.call('files.open', { project: p.id, path, by: 'agentloft.editor' as never }).catch((e: unknown) => e)
  expect(other).toMatchObject({ code: 'refused' })
  // No path of the disk's leads there, whatever is asked.
  const program = await p.owner.call('files.openWith', { file: f.id, generation: f.generation, opener: { kind: 'command', argv: ['cat', '{file}'] }, place: 'tab', always: false }).catch((e: unknown) => e)
  expect(program).toMatchObject({ code: 'badParams' })
  const context = await browser.newContext()
  try {
    const guest = await joinAsGuest(context, await daemon.invite({ project: p.id }))
    await expect(guest.locator('body')).not.toContainText('fixed.txt')
  } finally {
    await context.close()
  }
})

test('its tab outlives a restart of the daemon', async ({ page }) => {
  await at(page)
  await press(page, 'fixed')
  await expect(text(page)).toContainText('OWN-FIXED')
  await daemon.restart()
  await page.reload()
  await topTab(page, 'fixed.txt').click()
  await expect(text(page)).toContainText('OWN-FIXED')
})
