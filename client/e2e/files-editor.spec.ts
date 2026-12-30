// The editor and picture views agentloft ships (`bundled/agentloft.editor`), as a person has them with nothing
// approved: the mock-up's editor steps in light and dark and at a phone's width, and core's own text once the plugin is
// turned off.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'
import type { FilesOpenParams, PluginId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, panelButton, topTab } from './goals/layout-helpers.ts'
import { ownSettings, paneOf, signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const nothing = () => {}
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
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => paneOf(await owner.call('files.open', { project: id, path, keep: true, ...over }))
  const write = (path: string, data: string | Buffer) => writeFileSync(join(folder, path), data)
  return { id, owner, file, write, remove: (path: string) => rmSync(join(folder, path)), read: (path: string) => readFileSync(join(folder, path), 'utf8') }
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

test('a picture follows the disk: written anew, half written, whole again', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file('docs/logo.png')).id)
  const size = frame(page).locator('#size')
  await expect(size).toHaveText('220 × 220')
  p.write('docs/logo.png', png(90, 40))
  await expect(size).toHaveText('90 × 40')
  const whole = png(300, 200)
  p.write('docs/logo.png', whole.subarray(0, 20))
  await expect(frame(page).getByRole('alert')).toContainText('can’t be drawn')
  p.write('docs/logo.png', whole)
  await expect(size).toHaveText('300 × 200')
  await expect(frame(page).getByRole('alert')).toBeHidden()
})

test('an SVG without a size of its own is given none, and fills its pane', async ({ page }) => {
  const p = await project()
  p.write('docs/free.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></svg>')
  await at(page, p.id, (await p.file('docs/free.svg')).id)
  const picture = frame(page).getByRole('img', { name: 'free.svg' })
  await expect(picture).toBeVisible()
  await expect(frame(page).locator('#size')).toBeHidden()
  await expect(frame(page).getByRole('button')).toHaveCount(0)
  expect((await picture.boundingBox())!.width).toBeGreaterThan(400)
  await shot(page, 'svg-free')
})

test('Try again keeps the keys in the picture’s page', async ({ page, browserName }) => {
  const p = await project()
  await at(page, p.id, (await p.file('docs/broken.png')).id)
  const again = frame(page).getByRole('button', { name: 'Try again' })
  // As the person gets there: a click in the page, then its keys. Safari's Tab passes buttons by, Option+Tab does not.
  const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
  await frame(page).locator('#stage').click({ position: { x: 20, y: 20 } })
  await page.keyboard.press(tab)
  await expect(again).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(frame(page).locator('#stage')).toBeFocused()
  await expect(again).toBeVisible()
  await page.keyboard.press(tab)
  await expect(again).toBeFocused()
})

test('the find button covers no text, however long the first line is', async ({ page }) => {
  const p = await project()
  p.write('docs/long.txt', `${'word '.repeat(200)}END\nsecond\n`)
  await at(page, p.id, (await p.file('docs/long.txt')).id)
  await expect(text(page)).toContainText('second')
  await frame(page).locator('.cm-line').first().click()
  await page.keyboard.press('End')
  await expect
    .poll(async () => {
      const caret = await frame(page).locator('.cm-cursor-primary').boundingBox()
      const find = await frame(page).getByRole('button', { name: 'Find and replace' }).boundingBox()
      return caret!.x + caret!.width <= find!.x
    })
    .toBe(true)
  await shot(page, 'find-long-line')
})

for (const scheme of ['light', 'dark'] as const)
  test(`until the text is there it says so, with no line and no caret, and typing goes to the text once it is: ${scheme}`, async ({ page }) => {
    const p = await project()
    await page.emulateMedia({ colorScheme: scheme })
    let go = nothing
    const held = new Promise<void>((r) => (go = r))
    await page.route('**/d/*', async (route) => (await held, route.continue()))
    const f = await p.file('src/webhooks/retry.ts')
    await at(page, p.id, f.id)
    await topTab(page, 'retry.ts').click()
    await expect(frame(page).getByRole('status')).toHaveText('Opening the file…')
    await expect(frame(page).getByRole('status')).toBeVisible()
    await expect(frame(page).locator('.cm-content')).toBeHidden()
    await expect(frame(page).locator('.cm-gutters')).toBeHidden()
    await shot(page, 'opening')
    go()
    await expect(text(page)).toContainText('STEPS')
    await expect(frame(page).getByText('Opening the file…')).toHaveCount(0)
    await expect(text(page)).toBeFocused()
    await page.keyboard.type('// typed')
    await expect.poll(() => p.read('src/webhooks/retry.ts')).toBe(`// typed${RETRY}`)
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

const openWith = (page: Page) => pane(page).getByRole('button', { name: 'Open with…' })
const asked = (page: Page, name: string) => page.getByRole('dialog', { name: `Open ${name} with` })

for (const scheme of ['light', 'dark'] as const)
  for (const size of [{ name: 'desktop', width: 1280, height: 720 }, { name: 'phone', width: 390, height: 760 }])
    test(`an SVG is changed as text, once and then always, by the keyboard: ${scheme}, ${size.name}`, async ({ page }) => {
      const errors = broken(page)
      await page.emulateMedia({ colorScheme: scheme })
      await page.setViewportSize(size)
      const p = await project()
      p.write('docs/other.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>')
      const f = await p.file('docs/mark.svg')
      await at(page, p.id, f.id)
      await expect(frame(page).getByRole('img', { name: 'mark.svg' })).toBeVisible()
      await shot(page, 'bar')

      // Cancelled, the keys go back to the button.
      await openWith(page).focus()
      await page.keyboard.press('Enter')
      const dialog = asked(page, 'mark.svg')
      await expect(dialog.getByRole('radio', { name: /^Pictures/ })).toBeFocused()
      await expect(dialog.getByText('Comes with agentloft, opens .svg files now')).toBeVisible()
      await shot(page, 'open-with')
      const { violations } = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(violations.map((v) => v.id)).toEqual([])
      errors.length = 0
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(openWith(page)).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(dialog.getByRole('radio', { name: /^Pictures/ })).toBeFocused()
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialog).toBeHidden()
      await expect(openWith(page)).toBeFocused()
      // Opened with what shows it already, the file has them.
      await page.keyboard.press('Enter')
      await dialog.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(page.locator(`.vframe[data-file="${f.id}"] iframe`)).toBeFocused()
      await openWith(page).focus()

      // This once: the next one is a picture as before.
      await page.keyboard.press('Enter')
      await expect(dialog.getByRole('radio', { name: /^Pictures/ })).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(dialog.getByRole('radio', { name: /^Editor/ })).toBeChecked()
      await page.keyboard.press('Enter')
      await expect(dialog).toBeHidden()
      await expect(text(page)).toContainText('<svg')
      await expect(text(page)).toBeFocused()
      await page.keyboard.type('<!-- a -->')
      await expect(saved(page)).toHaveText('Saved')
      expect(p.read('docs/mark.svg')).toMatch(/^<!-- a --><svg/)
      expect((await p.file('docs/other.svg')).opener).toMatchObject({ opener: 'picture' })
      expect(errors).toEqual([])

      // From now on.
      await openWith(page).click()
      await dialog.getByRole('checkbox', { name: 'Always open .svg files this way' }).check()
      await dialog.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(page.getByText('.svg files open with Editor from now on')).toBeVisible()
      p.write('docs/third.svg', '<svg/>')
      expect((await p.file('docs/third.svg')).opener).toMatchObject({ opener: 'editor' })

      // And back, for the tests that follow.
      await openWith(page).click()
      await dialog.getByRole('radio', { name: /^Pictures/ }).check()
      await dialog.getByRole('checkbox', { name: 'Always open .svg files this way' }).check()
      await dialog.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(frame(page).getByRole('img', { name: 'mark.svg' })).toBeVisible()
      expect((await p.file('docs/third.svg')).id).toBeGreaterThan(0)
    })

test('⌘B in the editor is the left panel’s, and its lines keep their numbers', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file('src/webhooks/retry.ts')).id)
  await ownSettings(page.context(), { preset: 'cmd' })
  await expect(frame(page).locator('.cm-lineNumbers')).toContainText('5')
  const left = panelButton(page, 'Left panel')
  const was = (await left.getAttribute('aria-pressed'))!
  await text(page).click()
  await page.keyboard.press('Meta+b')
  await expect(left).not.toHaveAttribute('aria-pressed', was)
  await expect(saved(page)).toHaveText('')
  expect(p.read('src/webhooks/retry.ts')).toBe(RETRY)
})

test('what is typed and not saved goes along to another opener and back', async ({ page }) => {
  const p = await project()
  const f = await p.file('docs/mark.svg')
  await p.owner.call('files.openWith', { file: f.id, generation: f.generation, opener: { kind: 'plugin', plugin: EDITOR, opener: 'editor' }, place: 'tab' })
  await at(page, p.id, f.id)
  await expect(text(page)).toContainText('<svg')
  await text(page).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('mine ')
  // Somebody else writes the file while the person types in it.
  p.write('docs/mark.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>')
  await openWith(page).click()
  const dialog = asked(page, 'mark.svg')
  await dialog.getByRole('radio', { name: /^Pictures/ }).check()
  await dialog.getByText('In an overlay').click()
  await dialog.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.locator('dialog.ovl[open]')).toHaveCount(1)
  await expect(frame(page).getByRole('img', { name: 'mark.svg' })).toBeVisible()
  await expect(pane(page).getByText('This file changed on disk while you were typing')).toBeVisible()
  await shot(page, 'conflict-over-picture')
  await openWith(page).click()
  await dialog.getByRole('radio', { name: /^Editor/ }).check()
  await dialog.getByText('In a tab').click()
  await dialog.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.locator('dialog.ovl[open]')).toHaveCount(0)
  await expect(text(page)).toContainText('mine')
  await pane(page).getByRole('button', { name: 'Keep mine' }).click()
  await expect.poll(() => p.read('docs/mark.svg')).toContain('mine')
})
