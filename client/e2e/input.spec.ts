import { execSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

const MIB = 1_048_576

/** Pastes `bytes` of the letter a into the shown terminal, as the browser hands a paste to it; with `lines`, a
 * newline ends every 1000th byte. */
async function paste(page: Page, bytes: number, lines = false) {
  await page
    .getByRole('main')
    .locator('textarea.xterm-helper-textarea')
    .evaluate((el, [n, l]) => {
      const data = new DataTransfer()
      data.setData('text/plain', l ? ('a'.repeat(999) + '\n').repeat(Math.ceil(n / 1000)) : 'a'.repeat(n))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, [bytes, lines] as const)
}

async function command(argv: string[], title: string) {
  const owner = await daemon.owner()
  return (await owner.call('terminal.open', { project: seeded.project, launch: { kind: 'command', argv }, title, cols: 100, rows: 30 })).terminal
}

test('a paste of 3 MiB reaches a program that reads it, whole', async ({ page }) => {
  const out = join(daemon.home, 'pasted')
  const terminal = await command(['sh', '-c', `stty raw -echo; head -c ${3 * MIB} > '${out}'`], 'reader')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${terminal}`)
  await expect(page.getByRole('main', { name: 'reader' })).toBeVisible()
  await page.getByRole('main').locator('.xterm').click()
  await paste(page, 3 * MIB)
  await expect.poll(() => (existsSync(out) ? statSync(out).size : 0), { timeout: 20_000 }).toBe(3 * MIB)
  await expect(page.getByText(/cut short/)).toHaveCount(0)
})

test('a paste a program does not read stops with a word where the person types', async ({ page }) => {
  const terminal = await command(['sleep', '600'], 'sleeper')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${terminal}`)
  await expect(page.getByRole('main', { name: 'sleeper' })).toBeVisible()
  await page.getByRole('main').locator('.xterm').click()
  // In lines: the terminal holds whole lines for a program that reads none, and then the program's queue fills. (One
  // line longer than the terminal's line limit is thrown away by the system instead.)
  await paste(page, 3 * MIB, true)
  await expect(page.getByRole('main').getByText('Paste cut short: the program is not reading its input')).toBeVisible({ timeout: 20_000 })
})

test('keys typed at a tab still attaching, then left, never run in it later', async ({ page }) => {
  const [t1, t2] = seeded.tabs as [number, number]
  // t2's attach answer is held until the test lets it go: the person sees a blank pane.
  let release!: () => void
  const released = new Promise<void>((r) => (release = r))
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    const held = new Set<number>()
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as { id?: number; method?: string; params?: { terminal?: number } }
        if (msg.method === 'terminal.attach' && msg.params?.terminal === t2 && msg.id !== undefined) held.add(msg.id)
      }
      server.send(m)
    })
    server.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as { id?: number; type?: string }
        if (msg.type === 'response' && msg.id !== undefined && held.has(msg.id)) {
          held.delete(msg.id)
          void released.then(() => ws.send(m))
          return
        }
      }
      ws.send(m)
    })
  })
  const blind = join(daemon.home, 'typed-while-attaching')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${t2}`)
  await expect(page.getByRole('main', { name: 't2' })).toBeVisible()
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(`touch ${blind}`)
  await page.keyboard.press('Enter')
  // The person gives up and goes to t1, then comes back to t2 once its attach has answered.
  await page.getByRole('list', { name: 'Tabs' }).getByRole('button', { name: 't1', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/t/${t1}$`))
  release()
  await page.waitForTimeout(500)
  await page.getByRole('list', { name: 'Tabs' }).getByRole('button', { name: 't2', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/t/${t2}$`))
  // Keys typed now do run (the control), and the ones typed while it attached did not.
  const after = join(daemon.home, 'typed-after-attach')
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(`touch ${after}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => existsSync(after), { message: 'keys typed at the attached tab run' }).toBe(true)
  expect(existsSync(blind), 'keys typed while the tab attached ran later').toBe(false)
})

test('a guest is not told typing is paused while agentloft is away: a guest never types', async ({ context }) => {
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Watcher' }))
  await expect(guest.getByRole('main')).toBeVisible()
  const pid = Number(execSync(`lsof -ti tcp:${new URL(daemon.url).port} -sTCP:LISTEN`).toString().trim())
  process.kill(pid, 'SIGINT')
  const notice = guest.getByText('Reconnecting to agentloft…')
  await expect(notice).toBeVisible()
  await expect(guest.locator('.reconnecting')).not.toContainText('Typing')
  await daemon.restart()
  await expect(notice).toBeHidden({ timeout: 15_000 })
})
