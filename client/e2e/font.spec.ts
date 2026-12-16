import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())

// Fonts with clearly different cell widths (xterm's cell is a W wide), on macOS and on Linux runners.
const CANDIDATES = ['Menlo', 'Verdana', 'Courier New', 'Arial', 'DejaVu Sans Mono', 'DejaVu Sans', 'Liberation Mono']

/** Two fonts this browser has whose W differs by more than a tenth. */
async function twoFonts(page: Page): Promise<[string, string]> {
  const widths = await page.evaluate((names) => {
    const c = document.createElement('canvas').getContext('2d')!
    const w = (font: string) => {
      c.font = `40px ${font}`
      return c.measureText('W').width
    }
    const generic = ['monospace', 'serif', 'sans-serif']
    return names
      .filter((n) => generic.some((g) => w(`"${n}", ${g}`) !== w(g)))
      .map((n) => [n, w(`"${n}"`)] as const)
  }, CANDIDATES)
  for (const [a, wa] of widths) for (const [b, wb] of widths) if (wb > wa * 1.1) return [a, b]
  throw new Error(`no two installed fonts of different widths among ${CANDIDATES.join(', ')}`)
}

test('changing the font of an open terminal changes its cell width', async ({ context, page }) => {
  const socket = await watchSocket(page)
  await signIn(page, daemon)
  const screen = page.getByRole('main').locator('.xterm-screen')
  await expect(screen).toBeVisible()
  const cell = async () => {
    const size = socket.size()
    if (!size) return 0
    return (await screen.boundingBox())!.width / size.cols
  }
  const [narrow, wide] = await twoFonts(page)

  // The font is changed in Settings in another window; the open terminal follows.
  const settings = await context.newPage()
  await settings.goto(`${daemon.url}/settings/appearance`)
  const field = settings.getByLabel('Font')
  const setFont = async (name: string) => {
    await field.fill(name)
    await field.press('Enter')
    await expect(field).toHaveValue(name)
    await expect(settings.getByText('Not installed on this computer')).toHaveCount(0)
  }

  await setFont(narrow)
  await expect.poll(cell).toBeGreaterThan(0)
  const before = await cell()
  await setFont(wide)
  await expect.poll(cell).toBeGreaterThan(before * 1.1)

  // A font this computer does not have says so.
  await field.fill('No Such Font Anywhere')
  await expect(settings.getByText('Not installed on this computer')).toBeVisible()
})
