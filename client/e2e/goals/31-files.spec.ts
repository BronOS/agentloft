// Goal 31: files, as docs/ux/screens/files.html walks through them. A person looks at files in the tree, types in one while
// an agent writes the same one, makes, renames, moves and throws away files, decides what opens which, and comes to a file
// from a terminal's text and from an agent. The Trash is a folder of the test's.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { BUNDLED_ROOTS } from './agent-helpers.ts'
import { choose, pane, row, shown, side, spot, text } from './files-helpers.ts'
import { BIN, expect, screen, test, typeLine } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, overlay, topTab } from './layout-helpers.ts'
import { linkAndApprove } from './plugin-helpers.ts'

// Chromium takes what a trace's snapshots run in a page for the person's click there (28-browser.spec.ts).
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let daemon: Daemon
let owner: Client
let trash = ''
test.beforeAll(async () => {
  trash = mkdtempSync('/tmp/al-e2e-trash-')
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS, trash } })
  ctrlKeysEverywhere(daemon)
  owner = await daemon.owner()
})
test.afterAll(async () => {
  await daemon?.stop()
  if (trash) rmSync(trash, { recursive: true, force: true })
})

const RETRY = "import { delay } from '../lib/time'\n\nconst STEPS = [1, 5, 15, 60]\n\nexport async function retry(send) {\n  for (const s of STEPS) {\n    if (await send()) return true\n    await delay(s * 1000)\n  }\n  return false\n}\n"

let n = 0
/** A project as the mock-up has it, in the window. */
async function harbor(page: Page) {
  const called = `harbor${++n}`
  const { project: id } = await freshProject(daemon, owner, called, 0)
  const folder = join(daemon.home, called)
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(join(folder, path, '..'), { recursive: true })
    writeFileSync(join(folder, path), data)
  }
  write('src/webhooks/retry.ts', RETRY)
  write('src/webhooks/types.ts', 'export type Tries = number\n')
  write('docs/release.md', '# Release\n')
  write('scripts/deploy.sh', 'echo deploy\n')
  write('scripts/check.sh', 'echo check\n')
  write('harbor.sqlite', Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(3000)]))
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}`)
  await expect(row(page, 'src')).toBeVisible()
  const has = (path: string) => existsSync(join(folder, path))
  return { id, called, folder, write, has, read: (path: string) => (has(path) ? readFileSync(join(folder, path), 'utf8') : null) }
}

/** Types a name in the tree's field, which has the keys, and is done with it. */
async function name(page: Page, field: string, words: string) {
  await expect(side(page).getByRole('textbox', { name: field })).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type(words)
  await page.keyboard.press('Enter')
}

/** Types at the start of the file in front. */
async function typeFirst(page: Page, words: string) {
  await shown(page).locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type(words)
}

test('look, change, and meet an agent’s change in the same file', async ({ page }) => {
  const p = await harbor(page)
  await row(page, 'src').click()
  await row(page, 'webhooks').click()
  await row(page, 'types.ts').click()
  await expect(text(page)).toContainText('type Tries')
  await row(page, 'retry.ts').click()
  await expect(text(page)).toContainText('const STEPS')
  await expect(topTab(page, 'types.ts'), 'one preview, for the file looked at').toHaveCount(0)

  await typeFirst(page, '// mine\n')
  await expect(topTab(page, 'retry.ts')).not.toHaveClass(/preview/)
  await expect(pane(page).locator('output.saved')).toHaveText('Saved')
  expect(p.read('src/webhooks/retry.ts')).toBe(`// mine\n${RETRY}`)
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('STEPS')
  await expect(shown(page).getByRole('status')).toHaveText('2 found')
  await shown(page).getByRole('textbox', { name: 'Replace with' }).fill('WAITS')
  await shown(page).getByRole('button', { name: 'Replace all' }).click()
  await expect.poll(() => p.read('src/webhooks/retry.ts')).toBe(`// mine\n${RETRY.replaceAll('STEPS', 'WAITS')}`)
  await page.keyboard.press('Escape')

  // The agent writes while the person only looks: the new text shows. Then both have written.
  p.write('src/webhooks/retry.ts', 'the agent was here\n')
  await expect(text(page)).toHaveText('the agent was here')
  await typeFirst(page, 'me too: ')
  p.write('src/webhooks/retry.ts', 'the agent again\n')
  await expect(pane(page).getByText('This file changed on disk while you were typing')).toBeVisible()
  await pane(page).getByRole('button', { name: 'Compare' }).click()
  await expect(pane(page).locator('.compare mark')).toHaveText(['me too: the agent was here', 'the agent again'])
  expect(p.read('src/webhooks/retry.ts'), 'nothing is written before the person chose').toBe('the agent again\n')
  await pane(page).getByRole('button', { name: 'Keep mine' }).click()
  await expect.poll(() => p.read('src/webhooks/retry.ts')).toBe('me too: the agent was here\n')

  // What is not text has a card, which offers what this window can do with it.
  await row(page, 'harbor.sqlite').click()
  await expect(pane(page).getByText('This is not text, and nothing here opens .sqlite files yet')).toBeVisible()
  await expect(topTab(page, 'retry.ts'), 'what was typed in keeps its tab').toBeVisible()
})

test('a file made, filled, renamed, moved and thrown away in the tree', async ({ page }) => {
  const p = await harbor(page)
  await choose(page, 'docs', 'New folder')
  await name(page, 'Name of the new folder', 'plans')
  await expect(row(page, 'plans')).toBeFocused()
  // The button on top makes it in the folder that is chosen.
  await page.locator('.psec').getByRole('button', { name: 'New file' }).click()
  await name(page, 'Name of the new file', 'next.md')
  await expect(topTab(page, 'next.md')).toBeVisible()
  expect(p.read('docs/plans/next.md')).toBe('')
  await typeFirst(page, 'ship it')

  await row(page, 'next.md').click()
  await page.keyboard.press('F2')
  await name(page, 'New name for next.md', 'later.md')
  await expect(topTab(page, 'later.md'), 'its tab goes along').toBeVisible()
  await expect(topTab(page, 'next.md')).toHaveCount(0)
  await choose(page, 'later.md', /^Rename/)
  await name(page, 'New name for later.md', 'old/later.md')
  await expect.poll(() => p.read('docs/plans/old/later.md')).toBe('ship it')
  await expect(pane(page).locator('.where')).toHaveText('docs/plans/old/later.md')
  await typeFirst(page, 'do not ')
  await expect.poll(() => p.read('docs/plans/old/later.md')).toBe('do not ship it')

  await choose(page, 'plans', 'Move to Trash')
  const ask = page.getByRole('dialog', { name: 'Move plans to the Trash?' })
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toHaveCount(0)
  expect(p.has('docs/plans/old/later.md')).toBe(true)
  await choose(page, 'plans', 'Move to Trash')
  await ask.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(row(page, 'plans')).toHaveCount(0)
  expect(p.has('docs/plans')).toBe(false)
  const gone = (readdirSync(trash, { recursive: true }) as string[]).find((f) => f.endsWith('plans/old/later.md'))
  expect(gone && readFileSync(join(trash, gone), 'utf8'), 'whole, in the Trash').toBe('do not ship it')
  await expect(pane(page)).toContainText('This file is gone')
})

/** A plugin that shows files of `kind`, as a folder to link. */
function shower(id: string, title: string, kind: string): string {
  const dir = join(daemon.home, 'plugins', id)
  mkdirSync(join(dir, 'view'), { recursive: true })
  const manifest = {
    api: 2, id: `test.${id}`, name: title, version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Shows files.',
    contributes: { views: [{ id: 'v', page: 'view/index.html', title, hosts: ['file'] }], openers: [{ id: 'o', title, view: 'v', files: [kind] }] },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  writeFileSync(join(dir, 'view/index.html'), `<!doctype html><html lang="en"><title>${title}</title><script type="module" src="page.js"></script><body><pre></pre></body></html>`)
  writeFileSync(join(dir, 'view/page.js'), "import { view } from '/sdk/1/view.js'\nawait view.ready\ndocument.querySelector('pre').textContent = 'Drawn: ' + (await view.file.text())\n")
  return dir
}

test('who opens a type: the person’s command, a plugin that comes later, the person again, and back', async ({ page }) => {
  const p = await harbor(page)
  await row(page, 'scripts').click()
  await choose(page, 'deploy.sh', 'Open with…')
  const ask = page.getByRole('dialog', { name: 'Open deploy.sh with' })
  await expect(ask.getByRole('radio', { name: /^Editor/ })).toBeChecked()
  await ask.getByRole('textbox', { name: 'Command' }).fill(`sh -c 'cat "$1"; exec sleep 600' x {file}`)
  await ask.getByText('In an overlay').click()
  await ask.getByRole('checkbox', { name: 'Always open .sh files this way' }).check()
  await ask.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(overlay(page, /^deploy\.sh/)).toContainText('echo deploy')
  await page.mouse.click(3, 3)
  await expect(overlay(page, /^deploy\.sh/)).toHaveCount(0)

  // A plain click in the tree follows the choice.
  await row(page, 'check.sh').click()
  await expect(overlay(page, /^check\.sh/)).toContainText('echo check')
  await page.mouse.click(3, 3)
  await expect(overlay(page, /^check\.sh/)).toHaveCount(0)

  const opens = async (by: string) => {
    p.write(`scripts/${by}.sh`, 'x\n')
    await row(page, `${by}.sh`).click()
    await expect(pane(page).locator('.by')).toHaveText(by)
  }
  await linkAndApprove(daemon, shower('scripts', 'Scripts', '.sh'), [p.id])
  await opens('Scripts')
  await expect(shown(page).getByText('Drawn: x')).toBeVisible()

  // In Settings the person takes it back, for the editor; that wins over the plugin until it is taken away.
  await side(page).locator('body').press('Escape')
  await page.locator('.psec').getByRole('button', { name: 'Files: more' }).click()
  await page.getByRole('menuitem', { name: 'What opens which file…' }).click()
  const kind = page.locator('[data-kind=".sh"]')
  await kind.getByRole('combobox', { name: '.sh opens with' }).selectOption('Editor (as text)')
  await expect(kind).toContainText('Your choice. Without it: Scripts')
  await page.goto(`${daemon.url}/p/${p.id}`)
  await opens('Editor')
  await page.goto(`${daemon.url}/settings/files`)
  await page.getByRole('button', { name: 'Remove your choice for .sh' }).click()
  await expect(kind).not.toContainText('Your choice')
  await page.goto(`${daemon.url}/p/${p.id}`)
  p.write('scripts/again.sh', 'x\n')
  await row(page, 'again.sh').click()
  await expect(pane(page).locator('.by')).toHaveText('Scripts')
  await (await daemon.trusted()).call('plugin.uninstall', { plugin: 'test.scripts' as PluginId, deleteData: true })
  await opens('Editor')
})

const files = async (project: ProjectId) => (await owner.call('state.sync', {})).files.filter((f) => f.project === project).map((f) => f.path)

test('from a terminal’s text at its line, from an agent in the background, and from outside only after a yes', async ({ page }) => {
  const p = await harbor(page)
  const notes = join(daemon.home, `${p.called}-notes`)
  mkdirSync(notes)
  writeFileSync(join(notes, 'plan.txt'), 'the plan\n')
  await open(owner, p.id, 'lead', { launch: { kind: 'command', argv: ['/bin/sh', '-i'] } })
  await topTab(page, 'lead').click()
  // The line typed goes with `clear`, and never names the file itself.
  await typeLine(page, "clear; printf 'see src/webhooks/%s:7\\n' retry.ts")
  const at = async (words: string) => {
    const s = await spot(page, words)
    await page.mouse.move(s.x, s.y + 200)
    await page.mouse.move(s.x, s.y, { steps: 3 })
    await expect(page.getByRole('main').locator('[title^="Open "]')).toHaveCount(1)
    await page.mouse.click(s.x, s.y)
  }
  await at('src/webhooks/retry.ts:7')
  await expect(shown(page).locator('.cm-activeLine')).toContainText('if (await send())')

  // An agent’s program asks for one: it waits behind, marked, and what the person looks at stays.
  await open(owner, p.id, 'agent', { launch: { kind: 'command', argv: ['sh', '-c', `'${join(BIN, 'aloft')}' file open docs/release.md; exec sleep 600`] } })
  const tab = topTab(page, 'release.md')
  await expect(tab.getByText('new', { exact: true })).toBeVisible()
  await expect(topTab(page, 'retry.ts')).toHaveAttribute('aria-selected', 'true')
  await tab.click()
  await expect(text(page)).toContainText('# Release')
  await expect(tab.getByText('new', { exact: true })).toHaveCount(0)

  await topTab(page, 'lead').click()
  await typeLine(page, `clear; echo '${notes}/'pl''an.txt`)
  await at('plan.txt')
  await expect(pane(page).getByText(/^Show files from .*-notes in harbor\d+\?$/)).toBeVisible()
  await expect(page.getByText('the plan')).toHaveCount(0)
  await pane(page).getByRole('button', { name: 'Show this folder' }).click()
  await expect(text(page)).toContainText('the plan')
  await expect(screen(page)).toHaveCount(0)
  expect((await files(p.id)).toSorted()).toEqual([realpathSync(join(notes, 'plan.txt')), 'docs/release.md', 'src/webhooks/retry.ts'].toSorted())
})
