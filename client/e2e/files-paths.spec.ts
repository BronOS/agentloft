// Files a terminal's text names, and files outside the project: a line under what is there, a click that opens it at its
// line, a program that takes the mouse, and a folder asked about for showing, then for changing.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { ProjectId, StateSnapshot } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { row, spot } from './goals/files-helpers.ts'
import { BIN, expect, screen, test, typeLine } from './goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, topTab } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const LONG = 'src/a-long-folder-name/another-long-folder-name/and-one-more-long-folder-name/yet-another-folder/the-file-itself.ts'

let n = 0
async function project() {
  const owner = await daemon.owner()
  const name = `paths${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  const outside = join(daemon.home, `${name}-notes`)
  mkdirSync(join(folder, LONG, '..'), { recursive: true })
  mkdirSync(outside)
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n')
  for (const f of ['src/app.txt', 'src/my notes.txt', LONG]) writeFileSync(join(folder, f), lines)
  writeFileSync(join(outside, 'plan.txt'), 'the plan\nsecond\n')
  await open(owner, id, 'lead', { launch: { kind: 'command', argv: ['/bin/sh', '-i'] } })
  const files = async () => ((await owner.call('state.sync', {})) as StateSnapshot).files.filter((f) => f.project === id).map((f) => `${f.path}${f.line ? `:${f.line}` : ''}`)
  return { id, folder, outside, owner, files }
}

async function at(page: Page, id: ProjectId) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}`)
  await expect(screen(page)).toBeVisible()
}

const hint = (page: Page) => page.getByRole('main').locator('[title^="Open "], [title*="opens "]')

/** The pointer goes to `text`, from elsewhere, and rests. */
async function rest(page: Page, text: string) {
  const s = await spot(page, text)
  await page.mouse.move(s.x, s.y + 200)
  await page.mouse.move(s.x, s.y, { steps: 3 })
  return s
}

async function click(page: Page, text: string, opens: string) {
  const s = await rest(page, text)
  await expect(hint(page)).toHaveAttribute('title', `Open ${opens}`)
  await page.mouse.click(s.x, s.y)
}

const back = (page: Page) => topTab(page, 'lead').click()
const text = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().locator('.cm-content')
const where = (page: Page) => page.locator('.file .where')

test('a path in a terminal opens at its line, from where the shell is, wrapped or with spaces', async ({ page }) => {
  const p = await project()
  await at(page, p.id)
  await typeLine(page, "clear; printf 'error in src/%s:%s:7, or no/such.txt\\n' app.txt 41")
  await click(page, 'src/app.txt:41', 'src/app.txt:41')
  await expect(where(page)).toHaveText('src/app.txt')
  await expect(text(page)).toContainText('line 41')
  expect(await p.files()).toEqual(['src/app.txt:41'])
  await expect(topTab(page, 'app.txt')).not.toHaveClass(/preview/)

  // What is not there has no line under it and opens nothing.
  await back(page)
  const none = await rest(page, 'no/such.txt')
  await page.waitForTimeout(400)
  await expect(hint(page)).toHaveCount(0)
  await page.mouse.click(none.x, none.y)
  expect(await p.files()).toEqual(['src/app.txt:41'])

  await typeLine(page, "cd src && clear && printf 'Read(%s)\\n' 'my no''tes.txt'")
  await click(page, 'my notes.txt', 'src/my notes.txt')
  await expect(where(page)).toHaveText('src/my notes.txt')

  await back(page)
  await page.setViewportSize({ width: 700, height: 600 })
  await typeLine(page, `clear; printf '%s:9\\n' ${LONG.replace('file-itself', "fi''le-itself")}`)
  await click(page, 'the-file-itself', `${LONG}:9`)
  await expect(where(page)).toContainText('the-file-itself.ts')
})

test('one path in two terminals of one pane opens each one’s own file, over tabs and projects', async ({ page }) => {
  // The same words, each shell in a folder of its own: whatever an earlier terminal's text was found to name is not this one's.
  const [a, b] = [await project(), await project()]
  for (const p of [a, b]) {
    mkdirSync(join(p.folder, 'src', 'src'))
    writeFileSync(join(p.folder, 'src', 'src', 'app.txt'), 'the inner one')
  }
  await open(a.owner, a.id, 'inner', { launch: { kind: 'command', argv: ['/bin/sh', '-c', 'cd src && exec /bin/sh -i'] } })
  await at(page, a.id)
  /** Says the path in the terminal shown, once its own text is there: what the pointer finds before is the one's before. */
  const say = async (who: string) => {
    await typeLine(page, `clear; echo ${who}':' 'see src/a''pp.txt'`)
    await expect(screen(page)).toContainText(`${who}: see src/app.txt`)
  }
  const names = async (file: string) => {
    const s = await rest(page, 'src/app.txt')
    await expect(hint(page)).toHaveAttribute('title', `Open ${file}`)
    return s
  }
  await topTab(page, 'lead').click()
  await say('one')
  await names('src/app.txt')
  await topTab(page, 'inner').click()
  await say('two')
  await names('src/src/app.txt')
  await topTab(page, 'lead').click()
  await expect(screen(page)).toContainText('one: see src/app.txt')
  await names('src/app.txt')

  // Another project's terminal, in the same window.
  await page.getByRole('button', { name: /^Project: / }).click()
  await page.getByRole('menuitemradio', { name: new RegExp(`paths${n}`) }).click()
  await expect(page).toHaveURL(new RegExp(`/p/${b.id}`))
  await say('three')
  const s = await names('src/app.txt')
  await page.mouse.click(s.x, s.y)
  await expect.poll(b.files).toEqual(['src/app.txt'])
  expect(await a.files()).toEqual([])
})

test('where the program takes the mouse, only Cmd or Ctrl+click is the person’s', async ({ page }) => {
  const p = await project()
  const got = join(p.folder, 'got')
  await at(page, p.id)
  // Mouse reports on; what the program is sent goes to a file.
  await typeLine(page, `clear; stty raw -echo; printf 'see src/%s\\033[?1000h\\033[?1006h' app.txt; cat > '${got}'`)
  const s = await rest(page, 'src/app.txt')
  // As the client reads it (`keys.ts`): the Chromium project says it is on Windows everywhere, and WebKit's user agent
  // names a Mac on Linux too.
  const mac = await page.evaluate(() => {
    const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
    return /mac/i.test(data?.platform || navigator.platform)
  })
  await expect(hint(page)).toHaveAttribute('title', `${mac ? '⌘-click' : 'Ctrl+click'} opens src/app.txt`)
  await page.mouse.click(s.x, s.y)
  const reports = () => readFileSync(got, 'latin1').split('\x1b[<').length - 1
  await expect.poll(reports).toBe(2)
  expect(await p.files()).toEqual([])
  const key = mac ? 'Meta' : 'Control'
  await page.keyboard.down(key)
  await page.mouse.click(s.x, s.y)
  await page.keyboard.up(key)
  await expect(where(page)).toHaveText('src/app.txt')
  expect(reports()).toBe(2)
})

test('a file outside is asked about before it is shown, and again before it is changed', async ({ page }, info) => {
  const p = await project()
  const plan = join(p.outside, 'plan.txt')
  await at(page, p.id)
  await typeLine(page, `clear; echo 'wrote ${p.outside}/'pl''an.txt`)
  const s = await rest(page, 'plan.txt')
  await expect(hint(page)).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('link.png') })
  expect(await p.files()).toEqual([])
  await page.mouse.click(s.x, s.y)
  const pane = page.locator('.file')
  await expect(pane.getByText(/^Show files from .*-notes in paths\d+\?$/)).toBeVisible()
  await expect(page.getByText('the plan')).toHaveCount(0)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: info.outputPath(`asks-${scheme}.png`) })
    expect((await new AxeBuilder({ page }).include('.file').analyze()).violations.map((v) => v.id)).toEqual([])
  }
  await pane.getByRole('button', { name: 'Show this folder' }).click()

  await expect(text(page)).toContainText('the plan')
  await text(page).click()
  await page.keyboard.press('Control+Home')
  await page.keyboard.type('mine ')
  await expect(pane.getByText(/^Let paths\d+ change files in .*-notes\?$/)).toBeVisible()
  await page.waitForTimeout(1500)
  expect(readFileSync(plan, 'utf8')).toBe('the plan\nsecond\n')
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: info.outputPath(`change-${scheme}.png`) })
  }
  await pane.getByRole('button', { name: 'Allow changes' }).click()
  await expect.poll(() => readFileSync(plan, 'utf8')).toContain('mine ')

  // Settings has the same list; taken back, the open file asks again.
  await page.goto(`${daemon.url}/settings/projects`)
  await page.getByRole('button', { name: `Folders paths${n} may show` }).click()
  const list = page.getByRole('dialog')
  await expect(list.getByText('Shows and changes files')).toBeVisible()
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: info.outputPath(`list-${scheme}.png`) })
  }
  await list.getByRole('button', { name: /^Take back/ }).click()
  await expect(list.getByText('No other folder.')).toBeVisible()
  const [file] = ((await p.owner.call('state.sync', {})) as StateSnapshot).files.filter((f) => f.project === p.id)
  expect(file!.asks).toBeTruthy()
})

for (const way of ['the tree', 'a path in a terminal', 'aloft file open'] as const) {
  for (const late of ['the close', 'its answer'] as const) {
    test(`a file closed and opened again at once by ${way} is there with the keys, and all that is typed, with ${late} late`, async ({ page }) => {
      const p = await project()
      // What the slow connection does from the close on: a second for the close alone, which the open overtakes, or 400 ms for each answer.
      let slow = false
      await page.routeWebSocket('**/ws', (ws) => {
        const server = ws.connectToServer()
        ws.onMessage((m) => {
          if (!m.toString().includes('"files.close"')) return server.send(m)
          slow = true
          if (late === 'the close') setTimeout(() => server.send(m), 1000)
          else server.send(m)
        })
        server.onMessage((m) => void (slow && late === 'its answer' ? setTimeout(() => ws.send(m), 400) : ws.send(m)))
      })
      await at(page, p.id)
      await row(page, 'src').click()
      await topTab(page, 'lead').click()
      await typeLine(page, "clear; printf 'see src/%s\\n' app.txt")
      await click(page, 'src/app.txt', 'src/app.txt')
      await expect(text(page)).toBeFocused()
      if (way === 'aloft file open') {
        // In the person's own shell: what they ask for there comes in front.
        await open(p.owner, p.id, 'shell', { launch: { kind: 'shell' } })
        await topTab(page, 'shell').click()
        await page.getByRole('main').locator('.xterm').click()
        await page.keyboard.type(`'${join(BIN, 'aloft')}' file open src/app.txt`)
        await topTab(page, 'app.txt').click()
        await expect(text(page)).toBeFocused()
      }
      await page.keyboard.type('before ')
      await page.getByRole('button', { name: 'Close app.txt', exact: true }).click()
      await expect.poll(() => slow).toBe(true)
      if (way === 'the tree') await row(page, 'app.txt').dblclick()
      else if (way === 'a path in a terminal') {
        await back(page)
        await click(page, 'src/app.txt', 'src/app.txt')
      } else {
        await topTab(page, 'shell').click()
        await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
        await page.keyboard.press('Enter')
      }
      await expect(text(page)).toBeFocused()
      await page.keyboard.type('after ', { delay: 30 })
      await page.waitForTimeout(2000)
      await expect(topTab(page, 'app.txt')).toHaveCount(1)
      await expect(text(page)).toBeFocused()
      await page.keyboard.type('end ')
      const words = () => readFileSync(join(p.folder, 'src/app.txt'), 'utf8').split('line 1\n')[0]!.trim().split(' ').toSorted()
      await expect.poll(words).toEqual(['after', 'before', 'end'])
    })
  }
}
