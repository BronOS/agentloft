// The reviewers' open questions (QA round 1), tried as a person would. Each test is one question; a failing one is a
// finding in members/qa-uma/report-r1.md.
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { startDaemon, type Daemon, type Seeded } from '../fixture.ts'
import { joinAsGuest, signIn } from '../pages.ts'
import { expect, screen, sync, test, typeLine } from './helpers.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

/** The daemon listening on the fixture's port. */
const daemonPid = () => Number(execSync(`lsof -ti tcp:${new URL(daemon.url).port} -sTCP:LISTEN`).toString().trim())

test('keys typed while the daemon is stopped do not run in the shell that starts after it', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await typeLine(page, 'echo up-$((6*7))')
  await expect(screen(page)).toContainText('up-42')
  // Stopped as a person stops it (Ctrl+C); the page says it is reconnecting.
  process.kill(daemonPid(), 'SIGINT')
  await expect(page.getByText('Reconnecting to agentloft…')).toBeVisible()
  const blind = join(daemon.home, 'typed-blind')
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(`touch ${blind}`)
  await page.keyboard.press('Enter')
  await daemon.restart()
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 15_000 })
  // Positive control: keys typed now do run.
  const after = join(daemon.home, 'typed-after')
  await typeLine(page, `touch ${after}`)
  await expect.poll(() => existsSync(after), { message: 'keys typed after the reconnect run' }).toBe(true)
  expect(existsSync(blind), 'a command typed while the daemon was down ran later, in a new shell').toBe(false)
})

test('the Share dialog, closed while Create link is in flight, shows the link under the guest’s name', async ({ page }) => {
  // The invite's answer is held 2 s, so the dialog is closed before it arrives.
  let hold = false
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    const held = new Set<number>()
    ws.onMessage((m) => {
      if (typeof m === 'string' && hold) {
        const msg = JSON.parse(m) as { id?: number; method?: string }
        if (msg.method === 'access.invite' && msg.id !== undefined) held.add(msg.id)
      }
      server.send(m)
    })
    server.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as { id?: number; type?: string }
        if (msg.type === 'response' && msg.id !== undefined && held.has(msg.id)) {
          setTimeout(() => ws.send(m), 2000)
          return
        }
      }
      ws.send(m)
    })
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  hold = true
  const dialog = page.getByRole('dialog', { name: /^Share / })
  await page.getByRole('button', { name: /^Share/ }).first().click()
  await dialog.getByLabel('For').fill('Inflight')
  await dialog.getByRole('button', { name: 'Create link' }).click()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect.poll(async () => (await sync(await daemon.owner())).access?.invites?.map((i) => i.name)).toContain('Inflight')
  await page.waitForTimeout(500)
  hold = false
  await page.getByRole('button', { name: /^Share/ }).first().click()
  await expect(dialog.getByLabel('Invite link')).toHaveValue(/\/join#/)
  await expect(dialog).toContainText('Link for Inflight')
})

test('a command that exits 0 at once, with closeOnExit "success", closes without an error', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  expect((await sync(await daemon.owner())).settings?.closeOnExit).toBe('success')
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  await page.getByRole('dialog').getByRole('textbox').first().fill('true')
  await page.getByRole('dialog').getByRole('button', { name: /Start|Open|Run/ }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.waitForTimeout(1500)
  await expect(page.getByRole('tablist', { name: 'Tabs' }).locator('.tab .lbl')).toHaveText(['t1', 't2'])
  await expect(page.locator('.toasts')).not.toContainText(/did not open|failed/i)
  await expect(page.getByRole('main')).toBeVisible()
  expect(errors).toEqual([])
})

test('a folder added twice in a different case is one project (macOS folders ignore case)', async () => {
  test.skip(process.platform !== 'darwin', 'a case-sensitive file system has two folders')
  const client = await daemon.owner()
  mkdirSync(join(daemon.home, 'Twin'), { recursive: true })
  const a = await client.call('project.add', { folder: '~/Twin' })
  const b = await client.call('project.add', { folder: '~/twin' })
  expect(b.id).toBe(a.id)
  expect((await sync(client)).projects.filter((p) => p.name.toLowerCase() === 'twin')).toHaveLength(1)
})

test('a tab whose folder is gone at a restart comes back marked, and the daemon starts', async () => {
  const client = await daemon.owner()
  mkdirSync(join(daemon.home, 'gone'), { recursive: true })
  const p = await client.call('project.add', { folder: '~/gone' })
  const { terminal } = await client.call('terminal.open', { project: p.id, launch: { kind: 'shell' }, title: 'g1', cols: 80, rows: 24 })
  rmSync(join(daemon.home, 'gone'), { recursive: true, force: true })
  await daemon.restart()
  const tab = (await sync(await daemon.owner())).tabs.find((t) => t.terminal === terminal)
  expect(tab?.state).toEqual({ kind: 'folderMissing' })
})

test('an OSC 8 link to javascript: does nothing when clicked, by the owner or a guest', async ({ context, page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[1]}`)
  await expect(page.getByRole('main', { name: 't2' })).toBeVisible()
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Lnk' }))
  await guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't2', exact: true }).click()
  await expect(guest.getByRole('main', { name: 't2' })).toBeVisible()
  await typeLine(
    page,
    String.raw`clear; printf '\033]8;;javascript:window.top.qaPwned=1\033\\JSLINK-AAAAAAAAAAAA\033]8;;\033\\\n\n\033]8;;http://example.invalid/qa\033\\HTTPLINK-BBBBBBBBBB\033]8;;\033\\\n'`,
  )
  const click = async (view: typeof page, text: string) => {
    await expect(screen(view)).toContainText(text)
    const b = (await screen(view).locator(':scope > div').filter({ hasText: text }).first().boundingBox())!
    await view.mouse.move(b.x + 30, b.y + b.height / 2)
    await view.mouse.move(b.x + 40, b.y + b.height / 2)
    await view.mouse.click(b.x + 40, b.y + b.height / 2)
    await view.waitForTimeout(500)
  }
  for (const view of [page, guest]) {
    const dialogs: string[] = []
    const onDialog = async (d: import('@playwright/test').Dialog) => {
      dialogs.push(d.message())
      await d.dismiss()
    }
    view.on('dialog', onDialog)
    await click(view, 'JSLINK')
    expect(dialogs, 'no prompt for a javascript: link').toEqual([])
    expect(await view.evaluate(() => (window as unknown as { qaPwned?: number }).qaPwned ?? null)).toBeNull()
    view.off('dialog', onDialog)
  }
  // Positive control: the owner's http link is a link (xterm asks before it navigates).
  const asked: string[] = []
  page.once('dialog', async (d) => {
    asked.push(d.message())
    await d.dismiss()
  })
  await click(page, 'HTTPLINK')
  expect(asked.join()).toContain('http://example.invalid/qa')
})
