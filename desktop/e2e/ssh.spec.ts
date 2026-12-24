// The app and a server over SSH: the system's own `ssh` and `sshd`, on loopback, with keys, a config and a known-hosts
// file of the test's own. A password cannot be tried here (an sshd that is not root checks none): test/tunnels.test.ts.

import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { answerDialogs, BIN, daemon, exited, freePort, launch, sandbox, shell, windowAt, type Sandbox } from './fixture.ts'

test.use({ actionTimeout: 8000 })

const shot = async (page: Page, name: string) => void (process.env.SHOTS && (await page.screenshot({ path: join(process.env.SHOTS, `ssh-${name}.png`) })))
const SSHD = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((p) => existsSync(p))
const me = userInfo().username
const APP = 'agentloft-app://first-run/'

interface Server {
  sb: Sandbox
  port: number
  /** The daemon there, on a port that is not the usual one. */
  startDaemon(): Promise<void>
  stopDaemon(): Promise<void>
  /** Ends every connection and answers none, until `startSshd`. */
  stopSshd(): Promise<void>
  startSshd(): Promise<void>
  done(): Promise<void>
}

/** A server at `box`: `client` is the sandbox of the app that connects to it. */
async function server(client: Sandbox): Promise<Server> {
  if (!SSHD) throw new Error('these tests need OpenSSH’s sshd (on Ubuntu: apt install openssh-server)')
  const sb = sandbox()
  const [port, daemonPort] = [await freePort(), await freePort()]
  const at = (f: string) => join(sb.dir, f)
  const key = (file: string, pass: string) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', pass, '-C', 'test', '-f', file])
  key(at('host'), '')
  // The person's own keys, on the app's side.
  mkdirSync(join(client.home, '.ssh'), { mode: 0o700 })
  for (const [name, pass] of [['id_ed25519', ''], ['locked', 'open sesame'], ['stranger', '']] as const) {
    key(join(client.home, '.ssh', name), pass)
    if (name !== 'stranger') appendFileSync(at('allowed'), readFileSync(join(client.home, '.ssh', `${name}.pub`)))
  }
  writeFileSync(client.env.AGENTLOFT_SSH_CONFIG!, `UserKnownHostsFile ${join(client.dir, 'known_hosts')}\nGlobalKnownHostsFile none\nIdentityAgent none\nHost box\n  HostName 127.0.0.1\n  Port ${port}\n  User ${me}\n  IdentityFile ${join(client.home, '.ssh/id_ed25519')}\nHost 127.0.0.1\n  IdentityFile none\n`)
  writeFileSync(at('sshd'), [`ListenAddress 127.0.0.1`, `Port ${port}`, `HostKey ${at('host')}`, `AuthorizedKeysFile ${at('allowed')}`, 'PidFile none', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'StrictModes no', `SetEnv "HOME=${sb.home}" "XDG_DATA_HOME=${join(sb.home, '.local/share')}" "AGENTLOFT_DATA_DIR=${sb.data}"`, ''].join('\n'))
  // Where an install has it: over SSH it is on no PATH.
  const bin = join(sb.home, '.local/share/agentloft/bin/aloft')
  mkdirSync(dirname(bin), { recursive: true })
  copyFileSync(BIN.aloft, bin)
  chmodSync(bin, 0o755)
  let sshd: ChildProcess
  let d: ChildProcess | null = null
  const s: Server = {
    sb,
    port,
    async startDaemon() {
      d = await daemon(sb, daemonPort)
    },
    async stopDaemon() {
      d?.stdin?.end()
      if (d) await exited(d)
      d = null
    },
    async startSshd() {
      sshd = spawn(SSHD, ['-D', '-e', '-f', at('sshd')], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH! }, detached: true })
      await new Promise<void>((up, no) => {
        let said = ''
        sshd.stderr!.on('data', (b: Buffer) => (said += b.toString()).includes('Server listening') && up())
        sshd.once('exit', () => no(new Error(`sshd ended: ${said}`)))
      })
    },
    async stopSshd() {
      // Its sessions are processes in sessions of their own: its children, by their parent.
      const kids = (pid: number): number[] =>
        execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([, p]) => p === pid).flatMap(([c]) => [c!, ...kids(c!)])
      for (const pid of [...kids(sshd.pid!), sshd.pid!]) {
        try {
          process.kill(pid)
        } catch {
          // Gone with its parent.
        }
      }
      await exited(sshd)
    },
    async done() {
      await s.stopDaemon()
      if (sshd.exitCode === null && sshd.signalCode === null) await s.stopSshd()
      sb.done()
    },
  }
  await s.startSshd()
  await s.startDaemon()
  const c = await shell(sb)
  mkdirSync(join(sb.home, 'shop-api'))
  await c.call('project.add', { folder: join(sb.home, 'shop-api') })
  c.close()
  return s
}

const kept = (sb: Sandbox) => JSON.parse(readFileSync(join(sb.data, 'desktop/daemons.json'), 'utf8')) as { origin: string; ssh: object }[]

async function form(app: ElectronApplication): Promise<Page> {
  const page = await windowAt(app, APP)
  await page.getByText('Connect to another computer', { exact: true }).first().click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('textbox', { name: 'Server' })).toBeFocused()
  return page
}
const go = (page: Page) => page.getByRole('button', { name: 'Connect', exact: true }).first().click()
const box = async (app: ElectronApplication): Promise<Page> => {
  const win = await windowAt(app, 'http://')
  await expect(win.getByRole('button', { name: /^Project: shop-api on / })).toBeVisible({ timeout: 15_000 })
  return win
}

test('a name from the SSH config: the server’s key once, then in; back at the next start and after a drop, and Remove leaves nothing', async () => {
  const sb = sandbox()
  const s = await server(sb)
  let app = await launch(sb)
  try {
    const page = await form(app)
    await go(page)
    await expect(page.getByText('Type the server')).toBeVisible()
    await page.getByRole('textbox', { name: 'Server' }).fill('box')
    await shot(page, 'form')
    await go(page)
    const ask = page.getByRole('dialog', { name: /^Is this .+\?$/ })
    await expect(ask).toContainText(/SHA256:[A-Za-z0-9+/]{43}/)
    await shot(page, 'key')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('textbox', { name: 'Server' })).toBeEnabled()
    await expect(page.locator('#wrong'), 'the person’s own no is no error').toBeHidden()
    await go(page)
    await ask.getByRole('button', { name: 'Connect' }).click()
    const win = await box(app)
    const { origin } = new URL(win.url())
    expect(origin).toMatch(/^http:\/\/box\.localhost:2\d{4}$/)
    expect(kept(sb).map(({ origin, ssh }) => ({ origin, ssh }))).toEqual([{ origin, ssh: { to: 'box', auth: 'auto' } }])
    await expect.poll(() => app.windows().some((w) => w.url().startsWith(APP))).toBe(false)

    // To the daemon the app is somewhere else.
    const c = await shell(s.sb)
    expect((await c.sync()).access!.devices.filter((x) => x.announced)).toHaveLength(1)
    c.close()
    await win.goto(`${origin}/settings/daemons`)
    await expect(win.locator('.dev-row').filter({ hasText: 'box · over SSH · connected · 1 project' })).toBeVisible()
    await shot(win, 'list')

    await app.close()
    app = await launch(sb)
    const again = await box(app)
    expect(new URL(again.url()).origin, 'the same address, so the same sign-in').toBe(origin)

    await s.stopSshd()
    await expect(again.getByRole('heading', { name: /^The connection to .* was lost$/ })).toBeVisible({ timeout: 15_000 })
    await expect(again.getByText('Your terminals and agents go on there.')).toBeVisible()
    await shot(again, 'lost')
    await s.startSshd()
    await expect(again.getByRole('button', { name: /^Project: shop-api on / })).toBeVisible({ timeout: 40_000 })

    await answerDialogs(app, 'yes')
    await again.goto(`${origin}/settings/daemons`)
    await again.getByRole('button', { name: /^Remove/ }).click()
    await expect.poll(() => kept(sb)).toEqual([])
    const c2 = await shell(s.sb)
    await expect.poll(async () => (await c2.sync()).access!.devices.filter((x) => x.announced)).toEqual([])
    c2.close()
    const port = Number(new URL(origin).port)
    await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'open', () => 'closed'), 'the tunnel is gone').toBe('closed')
  } finally {
    await app.close().catch(() => {})
    await s.done()
    sb.done()
  }
})

test('a key file and another port: its passphrase is asked for, and again after a restart, only on a click', async () => {
  const sb = sandbox()
  const s = await server(sb)
  let app = await launch(sb)
  try {
    const page = await form(app)
    await page.getByRole('textbox', { name: 'Server' }).fill(`${me}@127.0.0.1`)
    await page.getByLabel('Port').fill(String(s.port))
    await page.getByLabel('Sign in with').selectOption('key')
    await expect(page.getByLabel('Key', { exact: true }).locator('option')).toHaveText(['~/.ssh/id_ed25519', '~/.ssh/locked', '~/.ssh/stranger'])
    await page.getByLabel('Key', { exact: true }).selectOption('~/.ssh/locked')
    await shot(page, 'key-file')
    await go(page)
    await page.getByRole('dialog', { name: /^Is this/ }).getByRole('button', { name: 'Connect' }).click()
    const pass = page.getByRole('dialog', { name: 'Passphrase for your key' })
    await pass.getByRole('textbox').fill('wrong')
    await pass.getByRole('textbox').press('Enter')
    await expect(pass.getByText('That was not accepted. Try again.')).toBeVisible()
    await expect(pass.getByRole('textbox')).toHaveValue('')
    await shot(page, 'passphrase')
    await pass.getByRole('textbox').fill('open sesame')
    await pass.getByRole('button', { name: 'Continue' }).click()
    const { origin } = new URL((await box(app)).url())

    await app.close()
    app = await launch(sb)
    const away = await windowAt(app, `${APP}away.html`)
    await expect(away.getByRole('heading', { name: /needs you to sign in again$/ })).toBeVisible()
    expect(app.windows().some((w) => w.url().startsWith(`${APP}index.html`)), 'no question by itself').toBe(false)
    await shot(away, 'asks')
    await away.getByRole('button', { name: 'Connect' }).click()
    const own = await windowAt(app, `${APP}index.html#reconnect`)
    await expect(own.getByRole('textbox', { name: 'Server' })).toHaveValue(`${me}@127.0.0.1`)
    await own.getByRole('dialog').getByRole('textbox').fill('open sesame')
    await own.getByRole('dialog').getByRole('button', { name: 'Continue' }).click()
    expect(new URL((await box(app)).url()).origin).toBe(origin)
    // Nothing typed is in a file of the app's.
    expect(spawnSync('grep', ['-rlaF', 'open sesame', sb.data, sb.home], { encoding: 'utf8' }).stdout).toBe('')
  } finally {
    await app.close().catch(() => {})
    await s.done()
    sb.done()
  }
})

test('what is wrong is said where it was typed: refused, not running, no agentloft, another key', async () => {
  const sb = sandbox()
  const s = await server(sb)
  const app = await launch(sb)
  try {
    const page = await form(app)
    const wrong = page.locator('#wrong')
    await page.getByRole('textbox', { name: 'Server' }).fill('box')
    await page.getByLabel('Sign in with').selectOption('key')
    await page.getByLabel('Key', { exact: true }).selectOption('~/.ssh/stranger')
    // The config's own key would let it in.
    const config = sb.env.AGENTLOFT_SSH_CONFIG!
    writeFileSync(config, readFileSync(config, 'utf8').replace(/^ {2}IdentityFile .*id_ed25519$/m, ''))
    await go(page)
    await page.getByRole('dialog').getByRole('button', { name: 'Connect' }).click()
    await expect(wrong).toContainText('box did not let you in: Permission denied (publickey).')
    await expect(wrong.locator('code')).toHaveText('ssh -i ~/.ssh/stranger box')
    await expect(page.getByRole('textbox', { name: 'Server' })).toHaveAttribute('aria-invalid', 'true')
    await shot(page, 'refused')

    await page.getByLabel('Key', { exact: true }).selectOption('~/.ssh/id_ed25519')
    await s.stopDaemon()
    await go(page)
    await expect(wrong).toContainText('agentloft is on box, but it is not running.')
    await shot(page, 'stopped')

    writeFileSync(join(s.sb.home, '.local/share/agentloft/bin/aloft'), '#!/bin/sh\necho "usage: aloft open [--print]" >&2\nexit 2\n')
    await go(page)
    await expect(wrong).toContainText('The agentloft on box is older than this app.')
    chmodSync(join(s.sb.home, '.local/share/agentloft/bin/aloft'), 0o600)
    // This machine may have one installed for itself.
    if (!['/usr/local/bin/aloft', '/opt/homebrew/bin/aloft'].some(existsSync)) {
      await go(page)
      await expect(wrong).toContainText('box has no agentloft.')
    }

    await s.stopSshd()
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(s.sb.dir, 'host2')])
    writeFileSync(join(s.sb.dir, 'sshd'), readFileSync(join(s.sb.dir, 'sshd'), 'utf8').replace(join(s.sb.dir, 'host'), join(s.sb.dir, 'host2')))
    await go(page)
    await expect(wrong).toContainText('box does not accept ssh on port')
    await s.startSshd()
    await go(page)
    await expect(wrong).toContainText('box has another key than the one this computer remembers')
    await expect(wrong.locator('code')).toHaveText(`ssh-keygen -R '[127.0.0.1]:${s.port}'`)
    expect(existsSync(join(sb.data, 'desktop/daemons.json')), 'nothing was kept').toBe(false)
  } finally {
    await app.close().catch(() => {})
    await s.done()
    sb.done()
  }
})
