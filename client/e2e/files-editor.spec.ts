// The editor and picture views agentloft ships (`bundled/agentloft.editor`), as a person has them with nothing
// approved: the mock-up's editor steps in light and dark and at a phone's width, and core's own text once the plugin is
// turned off.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'
import type { FilesOpenParams, PluginId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, topTab } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const EDITOR = 'agentloft.editor' as PluginId

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

/** A PNG of one colour. */
function png(width: number, height: number): Buffer {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [36, 64, 94]).flat())])
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))])
}

const RETRY = `import { delay } from '../lib/time'

const STEPS = [1, 5, 15, 60]

export async function retry(d, send) {
  for (const seconds of STEPS) {
    if (await send(d)) return { ok: true, tries: d.tries }
    d.tries += 1
    await delay(seconds * 1000)
  }
  return { ok: false, tries: d.tries }
}
`

let n = 0
async function project() {
  const owner = await daemon.owner()
  const name = `harbor${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'src/webhooks'), { recursive: true })
  mkdirSync(join(folder, 'docs'))
  writeFileSync(join(folder, 'src/webhooks/retry.ts'), RETRY)
  writeFileSync(join(folder, 'docs/logo.png'), png(220, 220))
  writeFileSync(join(folder, 'docs/wide.png'), png(2400, 1600))
  writeFileSync(join(folder, 'docs/mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>fetch("/x")</script><circle cx="32" cy="32" r="30"/></svg>')
  writeFileSync(join(folder, 'docs/broken.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]))
  await open(owner, id, 'lead')
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => (await owner.call('files.open', { project: id, path, keep: true, ...over })).file
  return { id, owner, file, read: (path: string) => readFileSync(join(folder, path), 'utf8') }
}

async function at(page: Page, id: ProjectId, file: number) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}/f/${file}`)
}

const pane = (page: Page) => page.locator('.file')
const frame = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame()
const text = (page: Page) => frame(page).getByRole('textbox', { name: /: text$/ })
const saved = (page: Page) => pane(page).locator('output.saved')

/** What a person would see broken: the console's errors and the pages' own. */
function broken(page: Page): string[] {
  const seen: string[] = []
  page.on('console', (m) => m.type() === 'error' && seen.push(m.text()))
  page.on('pageerror', (e) => seen.push(String(e)))
  return seen
}

/** Nothing was broken until now, and axe finds nothing. Axe asks for the page's stylesheets itself, which the page's
 * rules refuse and the console says: that is not the page's doing. */
async function clean(page: Page, errors: string[]) {
  expect(errors).toEqual([])
  const { violations } = await new AxeBuilder({ page }).include('.file').include('.vframe').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.html).join(' ')}`)).toEqual([])
  errors.length = 0
}

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) })

for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ name: 'desktop', width: 1280, height: 720 }, { name: 'phone', width: 390, height: 760 }]) {
    test(`open, change and find in a file, and look at pictures: ${scheme}, ${size.name}`, async ({ page }) => {
      const errors = broken(page)
      await page.emulateMedia({ colorScheme: scheme })
      await page.setViewportSize(size)
      const p = await project()
      await at(page, p.id, (await p.file('src/webhooks/retry.ts', { line: 7 })).id)
      await expect(text(page)).toContainText('export async function retry')
      await expect(pane(page).locator('.by')).toHaveText('Editor')
      await expect(frame(page).locator('.cm-activeLine')).toContainText('if (await send(d))')
      await shot(page, 'editor')

      await frame(page).locator('.cm-line', { hasText: 'const STEPS' }).click()
      await page.keyboard.press('End')
      await page.keyboard.type(' // seconds')
      await expect(saved(page)).toHaveText('Saved')
      expect(p.read('src/webhooks/retry.ts')).toBe(RETRY.replace('60]', '60] // seconds'))

      // Find, by its button: a phone has no Ctrl+F.
      const find = frame(page).getByRole('button', { name: 'Find and replace' })
      await find.click()
      await expect(find).toBeHidden()
      await page.keyboard.type('tries')
      await expect(frame(page).getByRole('status')).toHaveText('5 found')
      await shot(page, 'find')
      await page.keyboard.press('Escape')
      await expect(find).toBeVisible()
      await clean(page, errors)

      await p.file('docs/logo.png')
      await page.goto(`${daemon.url}/p/${p.id}`)
      await topTab(page, 'logo.png').click()
      const picture = frame(page).getByRole('img', { name: 'logo.png' })
      await expect(picture).toBeVisible()
      await expect(pane(page).locator('.by')).toHaveText('Pictures')
      await expect(frame(page).locator('#size')).toHaveText('220 × 220')
      // Fitted as it is: there is no other size to show.
      await expect(frame(page).getByRole('button')).toHaveCount(0)
      await shot(page, 'picture')
      await clean(page, errors)

      const wide = await p.file('docs/wide.png')
      await page.goto(`${daemon.url}/p/${p.id}/f/${wide.id}`)
      const large = frame(page).getByRole('img', { name: 'wide.png' })
      await expect(large).toBeVisible()
      const width = async () => (await large.boundingBox())!.width
      const room = (await frame(page).locator('#stage').boundingBox())!.width
      expect(await width()).toBeLessThanOrEqual(room)
      await frame(page).getByRole('button', { name: 'Actual size' }).click()
      expect(await width()).toBe(2400)
      // Its far corner can be scrolled to.
      await frame(page).locator('#stage').evaluate((e) => e.scrollTo(0, 0))
      expect((await large.boundingBox())!.x).toBeGreaterThanOrEqual((await frame(page).locator('#stage').boundingBox())!.x)
      await frame(page).getByRole('button', { name: 'Fit' }).click()
      expect(await width()).toBeLessThanOrEqual(room)
      await shot(page, 'picture-wide')
      await clean(page, errors)
    })
  }
}

test('an SVG is drawn and runs nothing; a broken picture says so', async ({ page }) => {
  const p = await project()
  const asked: string[] = []
  page.on('request', (r) => asked.push(r.url()))
  await at(page, p.id, (await p.file('docs/mark.svg')).id)
  await expect(frame(page).getByRole('img', { name: 'mark.svg' })).toBeVisible()
  await expect(frame(page).locator('#size')).toHaveText('64 × 64')
  expect(asked.filter((u) => u.endsWith('/x'))).toEqual([])
  const b = await p.file('docs/broken.png')
  await page.goto(`${daemon.url}/p/${p.id}/f/${b.id}`)
  await expect(frame(page).getByRole('alert')).toContainText('can’t be drawn')
})

test('turned off, core shows the text itself, read only; its page says where it is on', async ({ page }) => {
  const p = await project()
  const f = await p.file('src/webhooks/retry.ts')
  await at(page, p.id, f.id)
  await expect(text(page)).toContainText('STEPS')
  await p.owner.call('plugin.enable', { plugin: EDITOR, project: p.id, on: false })
  await expect(pane(page).locator('pre')).toHaveText(RETRY, { useInnerText: false })
  await expect(page.locator('.vframe[data-file] iframe')).toHaveCount(0)
  await expect(pane(page).locator('.by')).toHaveCount(0)
  // A file opened now is core's from the start.
  const other = await p.file('docs/mark.svg')
  expect(other.opener).toEqual({ kind: 'card' })

  await p.owner.call('plugin.enable', { plugin: EDITOR, project: p.id, on: true })
  await expect(text(page)).toContainText('STEPS')

  await page.goto(`${daemon.url}/settings/plugin/${EDITOR}`)
  await expect(page.getByText('on in every project, new ones too')).toBeVisible()
  await expect(page.getByText('Reads and changes the files you open with it')).toBeVisible()
  await shot(page, 'plugin-page')
  await page.getByRole('button', { name: 'Turn off everywhere' }).click()
  await expect(page.getByText('a new project does not get it')).toBeVisible()
  await page.getByRole('button', { name: 'Turn on everywhere' }).click()
  await expect(page.getByText('on in every project, new ones too')).toBeVisible()
})
