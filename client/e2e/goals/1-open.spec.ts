// Goal 1: "`aloft open` prints a one-time link (no password, nothing open beyond loopback)". The link signs one
// browser in, once; a second use is told so; inside an agentloft tab `aloft open` is refused.

import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { startDaemon, type Daemon, type Seeded } from '../fixture.ts'
import { aloft, BIN, expect, fileText, test } from './helpers.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(0)
})
test.afterAll(() => daemon?.stop())

test('aloft open prints one link on the canonical origin, the secret in the fragment', async () => {
  const run = await aloft(daemon, ['open', '--print'])
  expect(run.code, run.err).toBe(0)
  const links = run.out.split('\n').filter((l) => l.startsWith('http'))
  expect(links).toHaveLength(1)
  const link = new URL(links[0]!)
  expect(link.origin).toBe(daemon.url)
  expect(link.pathname).toBe('/open')
  expect(link.search).toBe('')
  // 32 random bytes, base64url: never in the path, so never in a server log or a Referer.
  expect(link.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/)
  // Nothing secret goes to stderr.
  expect(run.err).not.toContain(link.hash.slice(1))
})

test('the link signs a browser in once; a second browser using it is told it was used', async ({ browser, page }) => {
  const link = await daemon.ownerLink()
  await page.goto(link)
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible()
  // The secret leaves the address bar once used.
  expect(page.url()).not.toContain('#')

  const other = await browser.newContext()
  const second = await other.newPage()
  await second.goto(link)
  await expect(second.getByText('This sign-in link has expired or was already used')).toBeVisible()
  await expect(second.getByRole('navigation', { name: 'Open projects' })).toHaveCount(0)
  await expect(second.getByText('aloft open', { exact: false }).first()).toBeVisible()
  expect(await second.evaluate(() => localStorage.getItem('agentloft.owner'))).toBeNull()
  await other.close()
})

test('a browser that was never signed in gets the sign-in page, not the app', async ({ page }) => {
  await page.goto(daemon.url)
  await expect(page.getByText('Sign in to agentloft')).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toHaveCount(0)
})

test('aloft open inside an agentloft tab is refused, and gives no link', async () => {
  const client = await daemon.owner()
  const out = join(daemon.home, 'aloft-in-tab.txt')
  // The tab's own environment, as a person's command in it would have; only the data folder is given (the daemon's
  // tabs do not carry it, and the test daemon's is not the default one).
  const script = `AGENTLOFT_DATA_DIR='${daemon.dataDir}' '${join(BIN, 'aloft')}' open --print > '${out}.tmp' 2>&1; echo "rc=$?" >> '${out}.tmp'; mv '${out}.tmp' '${out}'; sleep 60`
  await client.call('terminal.open', {
    project: seeded.project,
    launch: { kind: 'command', argv: ['/bin/sh', '-c', script] },
    title: 'aloft-in-tab',
    cols: 100,
    rows: 30,
  })
  const text = await fileText(out)
  expect(text).toMatch(/rc=1\s*$/)
  expect(text).not.toMatch(/https?:\/\//)
  expect(text).toMatch(/refused/i)

  // Positive control: the same command outside a tab gets a link.
  const outside = await aloft(daemon, ['open', '--print'])
  expect(outside.code).toBe(0)
  expect(outside.out).toMatch(/http:\/\/localhost:\d+\/open#/)
})

test('nothing listens beyond loopback', async () => {
  const port = new URL(daemon.url).port
  // Positive control: loopback answers.
  expect((await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' })).status).toBeLessThan(500)
  const outer = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && !a.internal)
    .map((a) => (a!.family === 'IPv6' ? `[${a!.address.split('%')[0]}]` : a!.address))
  test.skip(outer.length === 0, 'this machine has no non-loopback address')
  for (const host of outer) {
    const reached = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(3_000) }).then(
      () => true,
      () => false,
    )
    expect(reached, `${host}:${port}`).toBe(false)
  }
})
