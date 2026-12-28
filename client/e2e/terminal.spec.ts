import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'

// xterm draws with WebGL, which leaves no text to read: these tests turn WebGL off, so it falls back to its DOM
// renderer, and the shell's output is text in the page.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(12)
})
test.afterAll(() => daemon?.stop())

test('switching 10 tabs quickly attaches once; only the visible one is attached', async ({ page }) => {
  const socket = await watchSocket(page)
  await page.goto(await daemon.ownerLink())
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await expect.poll(() => socket.count('terminal.attach')).toBe(1)

  // Ten switches inside the debounce: → walks the tab row.
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't1', exact: true }).focus()
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('main', { name: 't11' })).toBeVisible()
  await expect.poll(() => socket.count('terminal.attach')).toBe(2)
  await page.waitForTimeout(500)
  expect(socket.count('terminal.attach')).toBe(2)
  expect(socket.count('terminal.detach')).toBe(1)

  // The shell answers in the visible tab.
  const terminal = page.getByRole('main', { name: 't11' })
  await terminal.click()
  await page.keyboard.type('echo e2e-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(terminal.locator('.xterm')).toContainText('e2e-42')
  expect(seeded.tabs).toHaveLength(12)
})

test('a tab opened from the + menu starts and is shown', async ({ page }) => {
  await signIn(page, daemon)
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  await page.keyboard.type('W=from-the; echo "$W-shell"; sleep 30')
  await page.getByRole('button', { name: 'Start' }).click()
  await expect(page.getByRole('main').locator('.xterm')).toContainText('from-the-shell')
})

test('the mouse moved while a tab gives way to a new shell types nothing there', async ({ page }) => {
  const owner = await daemon.owner()
  // A program that hears every move of the mouse, as Claude Code does.
  const argv = ['sh', '-c', "printf '\\033[?1003h\\033[?1006hmouse-here'; stty raw -echo; exec cat > /dev/null"]
  const at = { project: seeded.project, cols: 100, rows: 30 }
  const mouse = (await owner.call('terminal.open', { ...at, launch: { kind: 'command', argv }, title: 'mouse' })).terminal
  const quiet = (await owner.call('terminal.open', { ...at, launch: { kind: 'command', argv: ['cat', '-v'] }, title: 'quiet' })).terminal
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${mouse}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toContainText('mouse-here')
  const box = (await screen.boundingBox())!
  let n = 0
  const move = () => page.mouse.move(box.x + 40 + ((n++ * 23) % 400), box.y + 60 + (n % 5) * 20)
  await move()
  // The click comes from a script, so the mouse stays over the terminal and moves on through the whole switch.
  await page.getByRole('tab', { name: 'quiet', exact: true }).evaluate((t) => void setTimeout(() => (t as HTMLElement).click(), 50))
  for (const until = Date.now() + 1000; Date.now() < until; ) await move()
  await expect(page).toHaveURL(new RegExp(`/t/${quiet}$`))
  await page.getByRole('main').locator('textarea.xterm-helper-textarea').focus()
  await page.keyboard.type('mine')
  await expect(screen).toContainText('mine')
  expect((await screen.innerText()).replace(/\s+/g, ' ')).not.toMatch(/\d+;\d+M/)
})
