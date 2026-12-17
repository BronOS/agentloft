import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())

const SIZE = 32

/** Two of `names` whose cells at SIZE px differ by at least a pixel (width, or height: monospace fonts are close in
 * width and differ more in line height). */
async function twoFonts(page: Page, names: string[]): Promise<[string, string]> {
  const cells = await page.evaluate(
    ([list, size]) => {
      const c = document.createElement('canvas').getContext('2d')!
      return list.map((n) => {
        c.font = `${size}px "${n}", monospace`
        const m = c.measureText('W')
        return [n, Math.floor(m.width), Math.ceil(m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)] as const
      })
    },
    [names, SIZE] as const,
  )
  for (const a of cells) for (const b of cells) if (b[1] > a[1] || b[2] > a[2] + 1) return [a[0], b[0]]
  throw new Error(`no two fonts with different cells among ${names.join(', ')}`)
}

test('changing the font of an open terminal changes its cell size', async ({ context, page }) => {
  const socket = await watchSocket(page)
  await signIn(page, daemon)
  const screen = page.getByRole('main').locator('.xterm-screen')
  await expect(screen).toBeVisible()
  const cell = async () => {
    const size = socket.size()
    const box = await screen.boundingBox()
    return size && box ? `${(box.width / size.cols).toFixed(2)}x${(box.height / size.rows).toFixed(2)}` : ''
  }

  // The font is picked in Settings in another window; the open terminal follows.
  const settings = await context.newPage()
  await settings.goto(`${daemon.url}/settings/appearance`)
  const menu = settings.getByLabel('Font')
  await expect(menu).toBeEnabled()
  // The families by value: the built-in one is labelled "(built in)", a missing saved one "(not installed)".
  const families = await menu
    .locator('option')
    .evaluateAll((os) => (os as HTMLOptionElement[]).filter((o) => !o.text.endsWith('(not installed)')).map((o) => o.value))
  const [one, other] = await twoFonts(settings, families)
  const size = settings.getByLabel('Size')
  await size.fill(String(SIZE))
  await size.blur()

  await menu.selectOption(one)
  await expect(menu).toHaveValue(one)
  await expect.poll(cell).not.toBe('')
  await expect(settings.getByText('Not installed on this computer.')).toHaveCount(0)
  // Settled: the size after the new font and size reached the daemon and came back.
  let last = ''
  await expect
    .poll(async () => {
      const now = await cell()
      const same = now === last
      last = now
      return same
    }, { intervals: [500] })
    .toBe(true)
  const before = last
  await menu.selectOption(other)
  await expect(menu).toHaveValue(other)
  await expect.poll(cell).not.toBe(before)
})

test('the built-in fonts load from the daemon', async ({ page }) => {
  const fonts: string[] = []
  const blocked: string[] = []
  page.on('request', (r) => void (r.resourceType() === 'font' && fonts.push(r.url())))
  page.on('console', (m) => void (/Content Security Policy/i.test(m.text()) && blocked.push(m.text())))
  await signIn(page, daemon)
  // The page asks for both families; each comes from the daemon, under its own CSP.
  const loaded = await page.evaluate(async () => {
    await Promise.all(['13px Inter', '13px "JetBrains Mono"', 'bold 13px "JetBrains Mono"'].map((f) => document.fonts.load(f)))
    return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => `${f.family.replace(/"/g, '')} ${f.weight} ${f.style}`)
  })
  expect(loaded).toEqual(expect.arrayContaining(['Inter 400 700 normal', 'JetBrains Mono 400 normal', 'JetBrains Mono 700 normal']))
  expect(fonts.length).toBeGreaterThan(0)
  for (const url of fonts) expect(url).toMatch(new RegExp(`^${daemon.url}/theme/fonts/[\\w-]+\\.woff2$`))
  expect(blocked).toEqual([])
})

test('Russian and lines are drawn in the built-in font', async ({ page, browserName }) => {
  // Which font drew a character is only told by Chromium's DevTools protocol; WebKit runs the test above.
  test.skip(browserName !== 'chromium', 'the font that drew a character is told by Chromium only')
  await signIn(page, daemon)
  const probe = async (font: string, text: string) => {
    await page.evaluate(
      async ([family, chars]) => {
        document.getElementById('font-probe')?.remove()
        const el = Object.assign(document.createElement('span'), { id: 'font-probe', textContent: chars })
        el.style.font = `13px ${family}`
        document.body.append(el)
        await document.fonts.ready
      },
      [font, text],
    )
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { root } = await cdp.send('DOM.getDocument')
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#font-probe' })
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId })
    await cdp.detach()
    return fonts.map((f) => ({ family: f.familyName, custom: f.isCustomFont, glyphs: f.glyphCount }))
  }
  // A terminal's Russian, its box drawing and its blocks: every glyph from the built-in mono font, none from a fallback.
  const mono = 'Привет, мир ─│┌┐└┘├┤┬┴┼═║ ▀▄█░'
  expect(await probe('var(--al-font-mono)', mono)).toEqual([{ family: 'JetBrains Mono', custom: true, glyphs: [...mono].length }])
  const ui = 'Проекты и вкладки'
  // The variable file's own name for itself is "Inter Variable".
  expect(await probe('var(--al-font-ui)', ui)).toEqual([{ family: expect.stringMatching(/^Inter\b/), custom: true, glyphs: [...ui].length }])
})
