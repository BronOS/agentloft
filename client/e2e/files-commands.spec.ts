// The person's own commands for files, in a real window: chosen in Settings › Files or in "Open with…", run in a terminal
// that takes the file's place, brought up again by a second open, marked when an agent's program asked, and what Settings
// says of it all. The system's app is the desktop app's alone, so nothing here offers it.

import AxeBuilder from '@axe-core/playwright'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { FileOpener } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { BIN } from './goals/helpers.ts'
import { catTo, ctrlKeysEverywhere, freshProject, open, topTab } from './goals/layout-helpers.ts'
import { paneOf, signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

/** Writes down the arguments it was given, each in brackets, and stays. */
const SAY = `sh -c 'printf "[%s]" "$@" > said; exec sleep 600' x --`
/** Names that a shell would take apart, or a program take for an option. */
const NAMES = ['a b.say', `it's "so".say`, '-rf.say', '$(id).say']

let n = 0
async function project() {
  const owner = await daemon.owner()
  const name = `commands${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  for (const file of NAMES) writeFileSync(join(folder, file), 'text\n')
  writeFileSync(join(folder, 'notes.md'), '# notes\n')
  await open(owner, id, 'lead', { launch: catTo(join(folder, 'typed')) })
  const read = (file: string) => (existsSync(join(folder, file)) ? readFileSync(join(folder, file), 'utf8') : '')
  return { id, folder, owner, read }
}

const row = (page: Page, kind: string) => page.locator(`[data-kind="${kind}"]`)
const pane = (page: Page) => page.getByRole('main').locator('.file')
const keys = (page: Page) => page.locator('textarea.xterm-helper-textarea:focus')

async function settings(page: Page) {
  await page.goto(`${daemon.url}/settings/files`)
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible()
}

test('a type gets a command by the keyboard alone, and its files run in it, whatever they are called', async ({ page }) => {
  const p = await project()
  await signIn(page, daemon)
  await settings(page)
  await expect(row(page, '.md')).toHaveCount(0)
  await expect(row(page, '.png')).toContainText('Comes with agentloft')
  await expect(page.getByRole('option', { name: 'System app' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Add a type' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('textbox', { name: 'File type' })).toBeFocused()
  await page.keyboard.type('say')
  await expect(page.getByText('For .say files.')).toBeVisible()
  await page.getByLabel('Command', { exact: true }).focus()
  await page.keyboard.type(`${SAY} {file}`)
  await page.getByLabel('Opens', { exact: true }).selectOption('In a tab')
  await page.getByLabel('Command', { exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(row(page, '.say')).toContainText('Your choice. Without it: Editor')
  await expect(page.getByRole('combobox', { name: '.say opens with' })).toBeFocused()

  for (const name of NAMES) {
    const opened = await p.owner.call('files.open', { project: p.id, path: name })
    expect(opened.kind, name).toBe('terminal')
    await expect.poll(() => p.read('said'), { message: name }).toBe(`[--][${realpathSync(p.folder)}/${name}]`)
    expect(await p.owner.call('files.open', { project: p.id, path: name }), 'the same one again').toEqual(opened)
  }

  // Taken back, the next rule counts again.
  await settings(page)
  await page.getByRole('button', { name: 'Remove your choice for .say' }).click()
  await expect(page.getByText('.say files open with Editor again')).toBeVisible()
  await expect(row(page, '.say')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add a type' })).toBeFocused()
})

test('“Open with…” runs a command in the file’s place, with the keys, and the tab’s menu opens it another way', async ({ page }) => {
  const p = await project()
  const f = paneOf(await p.owner.call('files.open', { project: p.id, path: 'notes.md', keep: true }))
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
  await pane(page).getByRole('button', { name: 'Open with…' }).click()
  await page.getByRole('textbox', { name: 'Command' }).fill('cat')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Write {file} where the path goes')
  await page.getByRole('textbox', { name: 'Command' }).fill('sh -c \'read x; echo "$x" > got; exec sleep 600\' x {file}')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(pane(page)).toHaveCount(0)
  const tab = topTab(page, 'notes.md')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(keys(page)).toHaveCount(1)
  await page.keyboard.type('keys')
  await page.keyboard.press('Enter')
  await expect.poll(() => p.read('got')).toBe('keys\n')

  await tab.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: /Finder|file manager/ })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Open with…' }).click()
  await page.getByRole('radio', { name: /^Editor/ }).check()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(pane(page)).toBeVisible()
  await expect(topTab(page, 'notes.md')).toHaveCount(2)
})

test('a command in an overlay comes up again; what a program asks for waits in a tab, marked new', async ({ page }) => {
  const p = await project()
  await p.owner.call('files.setType', { kind: '.say', choice: { opener: { kind: 'command', argv: ['sh', '-c', 'cat "$1" - > shown', 'x', '{file}'] }, place: 'overlay' } })
  try {
    await signIn(page, daemon)
    await page.goto(`${daemon.url}/p/${p.id}`)
    await page.getByRole('main').locator('.xterm').click()
    const agent = `'${join(BIN, 'aloft')}' file open './a b.say'; exec sleep 600`
    await open(p.owner, p.id, 'agent', { launch: { kind: 'command', argv: ['sh', '-c', agent] } })
    const tab = topTab(page, 'a b.say')
    await expect(tab.getByText('new', { exact: true })).toBeVisible()
    await expect(topTab(page, 'lead')).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator('dialog.ovl[open]')).toHaveCount(0)
    await tab.click()
    await expect(tab.getByText('new', { exact: true })).toHaveCount(0)
    await expect.poll(() => p.read('shown')).toBe('text\n')

    // The person's own open goes where they chose.
    const f = paneOf(await p.owner.call('files.open', { project: p.id, path: '-rf.say', keep: true, pane: true }))
    await page.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
    const over = page.locator('dialog.ovl[open]')
    await pane(page).getByRole('button', { name: 'Open with…' }).click()
    await page.getByRole('radio', { name: /^sh/ }).check()
    await page.getByText('In an overlay').click()
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(over).toHaveAccessibleName(/-rf\.say/)
    await expect(keys(page)).toHaveCount(1)
    await page.keyboard.type('more')
    await page.keyboard.press('Enter')
    await expect.poll(() => p.read('shown')).toBe('text\nmore\n')
    // Hidden, and opened so again from a pane: the same one comes back, with the keys.
    await page.mouse.click(3, 3)
    await expect(over).toHaveCount(0)
    const again = paneOf(await p.owner.call('files.open', { project: p.id, path: '-rf.say', keep: true, pane: true }))
    await page.goto(`${daemon.url}/p/${p.id}/f/${again.id}`)
    await pane(page).getByRole('button', { name: 'Open with…' }).click()
    await page.getByRole('radio', { name: /^sh/ }).check()
    await page.getByText('In an overlay').click()
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(over).toHaveAccessibleName(/-rf\.say/)
    await expect(keys(page)).toHaveCount(1)
    await page.keyboard.type('and more')
    await page.keyboard.press('Enter')
    await expect.poll(() => p.read('shown')).toBe('text\nmore\nand more\n')
  } finally {
    await p.owner.call('files.setType', { kind: '.say' })
  }
})

test('typed in the person’s own shell, the command comes in front with the keys', async ({ page }) => {
  const p = await project()
  await p.owner.call('files.setType', { kind: '.say', choice: { opener: { kind: 'command', argv: ['sh', '-c', 'read x; echo "$x" > got; exec sleep 600', 'x', '{file}'] }, place: 'overlay' } })
  try {
    await open(p.owner, p.id, 'shell', { launch: { kind: 'shell' } })
    await signIn(page, daemon)
    await page.goto(`${daemon.url}/p/${p.id}`)
    await topTab(page, 'shell').click()
    await page.getByRole('main').locator('.xterm').click()
    await expect(keys(page)).toHaveCount(1)
    await page.keyboard.type(`'${join(BIN, 'aloft')}' file open 'a b.say'`)
    await page.keyboard.press('Enter')
    const tab = topTab(page, 'a b.say')
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(tab.getByText('new', { exact: true })).toHaveCount(0)
    await expect(keys(page)).toHaveCount(1)
    await page.keyboard.type('mine')
    await page.keyboard.press('Enter')
    await expect.poll(() => p.read('got')).toBe('mine\n')
  } finally {
    await p.owner.call('files.setType', { kind: '.say' })
  }
})

for (const scheme of ['light', 'dark'] as const)
  test(`Settings › Files and “Open with…”, looked at: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    const nvim: FileOpener = { kind: 'command', argv: ['nvim', '{file}'] }
    await p.owner.call('files.setType', { kind: '.sh', choice: { opener: nvim, place: 'overlay' } })
    await p.owner.call('files.setType', { kind: 'Makefile', choice: { opener: { kind: 'command', argv: ['less', '-R', '{file}'] }, place: 'tab' } })
    const look = async (name: string) => {
      const found = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).exclude('.xterm-screen').analyze()
      expect(found.violations.filter((v) => v.id !== 'aria-required-children').map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`), name).toEqual([])
      for (const width of [390, 1360]) {
        await page.setViewportSize({ width, height: 860 })
        // Nothing is cut off at the side.
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${name} at ${width}`).toBeLessThanOrEqual(0)
        if (process.env.FILES_SHOTS) await page.screenshot({ path: `${process.env.FILES_SHOTS}/${name}-${width}-${scheme}.png` })
      }
    }
    try {
      await signIn(page, daemon)
      await settings(page)
      await expect(row(page, 'makefile').or(row(page, 'Makefile'))).toBeVisible()
      await look('settings')
      await page.getByRole('button', { name: 'Add a type' }).click()
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      await expect(page.getByRole('alert')).toHaveText('Which type? For example .sh')
      await look('add')
      const f = paneOf(await p.owner.call('files.open', { project: p.id, path: 'notes.md', keep: true }))
      await page.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
      await pane(page).getByRole('button', { name: 'Open with…' }).click()
      await page.getByRole('textbox', { name: 'Command' }).fill('nvim')
      await page.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(page.getByRole('alert')).toBeVisible()
      await look('openwith')
    } finally {
      for (const kind of ['.sh', 'Makefile']) await p.owner.call('files.setType', { kind })
    }
  })
