// The pictures of README.md: the running app over a made-up shop, with the stand-in as its agents, light and dark. Nothing in
// them may name this computer or its person.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserContext, Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, STAND_IN, type Daemon } from '../fixture.ts'
import { approveBundled, BUNDLED_ROOTS, openAgent, typeLine, untilStatus } from '../goals/agent-helpers.ts'
import { choose, row, shown, text } from '../goals/files-helpers.ts'
import { aloft, expect, sync, test } from '../goals/helpers.ts'
import { freshProject, inStrip, open, topTab } from '../goals/layout-helpers.ts'
import { ownSettings, signIn } from '../pages.ts'
import { FILES, SAID } from './shop.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const OUT = join(ROOT, 'docs', 'images')

let daemon: Daemon
let owner: Client
let project: ProjectId
let fakes: string

test.beforeEach(async () => {
  fakes = mkdtempSync('/tmp/al-e2e-fakes-')
  // The stand-in as both agents: never the real ones.
  for (const as of ['claude', 'codex']) {
    writeFileSync(join(fakes, as), `#!/bin/sh\nexec '${STAND_IN}' --as ${as} --state "$HOME/../stand-in" --fixtures '${join(BUNDLED_ROOTS[0]!, `agentloft.${as}`, 'test', 'fixtures')}' "$@"\n`)
    chmodSync(join(fakes, as), 0o755)
  }
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS }, fakes: [fakes] })
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
  for (const [path, words] of Object.entries(FILES)) {
    mkdirSync(dirname(join(daemon.home, 'harbor', path)), { recursive: true })
    writeFileSync(join(daemon.home, 'harbor', path), words)
  }
  await approveBundled(daemon, [project])
  for (const id of ['agentloft.reply', 'agentloft.agents'] as PluginId[]) {
    const { stage } = await owner.call('plugin.stage', { source: { kind: 'bundled', id } })
    await owner.call('plugin.approve', { stage, enableIn: project })
  }
})
test.afterEach(async () => {
  await daemon?.stop()
  if (fakes) rmSync(fakes, { recursive: true, force: true })
})

type Said = keyof typeof SAID
const wordsOf = (said: Said) => {
  const file = join(daemon.home, `${said}.txt`)
  writeFileSync(file, SAID[said])
  return file
}

/** An agent whose screen shows `said`, and which then works on, waits, or asks the person. */
async function agent(kind: 'claude' | 'codex', title: string, said: Said, then: 'busy' | 'waiting' | 'needsYou') {
  const terminal = await openAgent(owner, project, kind, title)
  await untilStatus(owner, terminal, 'waiting')
  await says(terminal, said, then)
  return terminal
}
async function says(terminal: TerminalId, said: Said, then: 'busy' | 'waiting' | 'needsYou') {
  const draw = `{ printf '\\033[2J\\033[3J\\033[H'; cat ${wordsOf(said)}; } > /dev/tty`
  if (then === 'needsYou') {
    await typeLine(owner, terminal, 'ask')
    await untilStatus(owner, terminal, 'needsYou')
    return
  }
  await typeLine(owner, terminal, then === 'busy' ? `run ${draw}; sleep 80` : `run (sleep 1; ${draw}) >/dev/null 2>&1 &`)
  await untilStatus(owner, terminal, then)
}

/** A program that prints `said` and stays. */
const program = (title: string, said: Said) =>
  open(owner, project, title, { launch: { kind: 'command', argv: ['sh', '-c', `sleep 1; cat '${wordsOf(said)}'; exec sleep 600`] } })

const cli = async (...args: string[]) => {
  const r = await aloft(daemon, [...args, '--project', join(daemon.home, 'harbor')])
  expect(r.code, r.err).toBe(0)
  return r.out
}

async function at(page: Page, path = '') {
  await ownSettings(page.context(), { scheme: 'light', cursorBlink: false })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}${path}`)
}

async function panel(page: Page, name: 'Left panel' | 'Right panel' | 'Bottom panel', on: boolean) {
  const b = page.getByRole('button', { name, exact: true })
  if (((await b.getAttribute('aria-pressed')) === 'true') !== on) await b.click()
}

/** The picture in both schemes, as `docs/images/<name>-light.webp` and `-dark.webp`. */
async function shoot(context: BrowserContext, page: Page, name: string, options: { asIs?: boolean } = {}) {
  mkdirSync(OUT, { recursive: true })
  await page.evaluate(async () => void (await document.fonts.ready))
  // The terminals had the size of the connection that typed in them: this window takes them, as a person does.
  const fit = page.getByRole('button', { name: 'Fit to this screen' })
  await page.waitForTimeout(500)
  while (!options.asIs && (await fit.count())) {
    const n = await fit.count()
    await fit.first().click()
    await expect(fit).toHaveCount(n - 1)
  }
  await page.mouse.move(2, 400)
  for (const scheme of ['light', 'dark'] as const) {
    await ownSettings(context, { scheme })
    await page.waitForTimeout(900)
    const png = join(fakes, `${name}.png`)
    await page.screenshot({ path: png, caret: 'hide' })
    execFileSync('cwebp', ['-quiet', '-near_lossless', '60', '-m', '6', png, '-o', join(OUT, `${name}-${scheme}.webp`)])
  }
}

test('hero', async ({ context, page }) => {
  const lead = await agent('claude', 'checkout', 'checkout', 'busy')
  await agent('codex', 'payments', 'payments', 'needsYou')
  await agent('claude', 'webhooks', 'webhooks', 'waiting')
  const server = await program('dev server', 'server')
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: server }, to: { kind: 'dock', where: 'bottom' } })
  await at(page, `/t/${lead}`)
  await panel(page, 'Left panel', false)
  await cli('browser', 'open', join(daemon.home, 'harbor/site/checkout.html'))
  await expect(page.locator('[data-page] iframe').contentFrame().locator('iframe').contentFrame().getByText('Pay €97.00')).toBeVisible()
  await panel(page, 'Bottom panel', true)
  // More of the page than of the server's log: the person drags the panel's edge down.
  const edge = (await page.locator('.panel.bottom').boundingBox())!
  await page.mouse.move(edge.x + 400, edge.y - 3)
  await page.mouse.down()
  await page.mouse.move(edge.x + 400, edge.y + 57, { steps: 5 })
  await page.mouse.up()
  await shoot(context, page, 'hero')
})

test('splits', async ({ context, page }) => {
  const a = await agent('claude', 'webhooks', 'webhooks', 'waiting')
  const b = await agent('codex', 'review', 'review', 'busy')
  const c = await program('tests', 'tests')
  await agent('claude', 'checkout', 'checkout', 'busy')
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: b }, to: { kind: 'beside', pane: a, side: 'right' } })
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: c }, to: { kind: 'beside', pane: b, side: 'down' } })
  await at(page, `/t/${a}`)
  await panel(page, 'Left panel', true)
  for (const name of ['src', 'webhooks', 'payments', 'cart']) await row(page, name).click()
  await shoot(context, page, 'splits')
})

test('room', async ({ context, page }) => {
  let runs = 0
  const as = async (terminal: TerminalId, command: string) => {
    const file = join(daemon.home, `out-${++runs}`)
    await untilStatus(owner, terminal, 'waiting')
    await typeLine(owner, terminal, `run { ${command}; } > ${file} 2>&1; echo $? > ${file}.code`)
    await expect.poll(() => existsSync(`${file}.code`) && readFileSync(`${file}.code`, 'utf8').trim(), { timeout: 35_000 }).toBe('0')
    return readFileSync(file, 'utf8')
  }
  const lead = await openAgent(owner, project, 'claude', 'lead')
  await as(lead, /aloft room join \S+/.exec(await as(lead, 'aloft agent room "New checkout"'))![0])
  for (const [name, kind] of [['prices', 'claude'], ['payments', 'codex'], ['tester', 'claude']]) await as(lead, `aloft agent open ${kind} --room --name ${name}`)
  const of = async (name: string) => (await sync(owner)).rooms[0]!.members.find((m) => m.name === name)!.terminal
  await as(lead, 'aloft room doc put shared/plan.md "One part each."')
  await as(lead, 'aloft room send all "The plan is in shared/plan.md. Ask me before you change what two of you use."')
  await as(await of('prices'), 'aloft room send tester "The cart keeps its prices now. It is ready to test."')
  await as(await of('tester'), 'aloft room send prices "Eleven of twelve cards work. The last one shows the old total."')
  await as(await of('prices'), 'aloft room send tester "Found it: the total was rounded twice. Try again?"')
  for (const name of ['lead', 'prices', 'payments', 'tester']) await as(await of(name), 'aloft room read')
  await says(lead, 'lead', 'busy')
  for (const name of ['prices', 'tester']) await typeLine(owner, await of(name), 'sleep 80000')
  await at(page, `/t/${lead}`)
  await panel(page, 'Left panel', false)
  const button = inStrip(page, 'right', /New checkout/)
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
  await shoot(context, page, 'room')
})

test('notes', async ({ context, page }) => {
  const a = await agent('claude', 'webhooks', 'webhooks', 'waiting')
  await at(page, `/t/${a}`)
  await panel(page, 'Left panel', true)
  for (const name of ['src', 'webhooks']) await row(page, name).click()
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(text(page)).toContainText('Sends a webhook')
  const over = page.locator('dialog.ovl[open]')
  const note = async (line: string, words: string) => {
    await page.waitForTimeout(500)
    await shown(page).locator('.cm-line', { hasText: line }).click({ clickCount: 3 })
    await over.getByRole('group', { name: 'Selected text' }).getByRole('button', { name: /^Add note/ }).click()
    await expect(over.getByRole('group', { name: 'New note' }).getByRole('textbox')).toBeFocused()
    await page.keyboard.type(words)
    await page.keyboard.press('Enter')
  }
  await note('const STEPS', 'Five tries is a lot. Stop after a minute.')
  await note('answer.status < 500', 'Not for a 429: that server only asks us to wait.')
  await shown(page).locator('.cm-line').last().click()
  await over.getByRole('complementary', { name: 'Notes' }).getByRole('textbox', { name: 'On the whole file' }).fill('Add a test for each of these.')
  await shoot(context, page, 'notes', { asIs: true })
})

test('browser', async ({ context, page }) => {
  const a = await agent('claude', 'design', 'design', 'waiting')
  await agent('codex', 'payments', 'payments', 'busy')
  await at(page, `/t/${a}`)
  await panel(page, 'Left panel', false)
  const { page: id } = JSON.parse((await cli('browser', 'open', join(daemon.home, 'harbor/design/after-payment.html'))).split('\n')[0]!) as { page: number }
  await owner.call('layout.move', { project, item: { kind: 'page', page: id }, to: { kind: 'beside', pane: a, side: 'right' } })
  await expect(page.locator('[data-page] iframe').contentFrame().locator('iframe').contentFrame().getByText('It sails on Thursday')).toBeVisible()
  const bar = page.getByRole('separator', { name: /^Resize/ }).last()
  const edge = (await bar.boundingBox())!
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 200)
  await page.mouse.down()
  await page.mouse.move(edge.x - 170, edge.y + 200, { steps: 6 })
  await page.mouse.up()
  await shoot(context, page, 'browser')
})

test('phone', async ({ context, page }) => {
  const a = await agent('claude', 'checkout', 'phone', 'waiting')
  await agent('codex', 'payments', 'payments', 'needsYou')
  await page.setViewportSize({ width: 390, height: 720 })
  await at(page, `/t/${a}`)
  await expect(topTab(page, 'checkout')).toBeVisible()
  await shoot(context, page, 'phone')
})

// The app's own page, as `node desktop/build.mjs` builds it, with nothing behind its buttons: no window of the app opens here.
test('connect', async ({ page }) => {
  const dist = join(ROOT, 'desktop', 'dist', 'first-run')
  await page.route('http://first-run.test/**', (r) => r.fulfill({ path: join(dist, new URL(r.request().url()).pathname) }))
  await page.addInitScript(() => {
    const bridge = { platform: 'mac', keys: () => Promise.resolve([]), daemons: () => Promise.resolve([]) }
    Object.assign(window, { agentloftFirstRun: new Proxy(bridge, { get: (b, k) => (b as Record<string | symbol, unknown>)[k] ?? (() => Promise.resolve(null)) }) })
  })
  await page.setViewportSize({ width: 600, height: 560 })
  await page.goto('http://first-run.test/index.html#connect')
  await page.locator('#to').fill('mia@build-server')
  await page.evaluate(async () => void (await document.fonts.ready))
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.waitForTimeout(300)
    const png = join(fakes, 'connect.png')
    await page.screenshot({ path: png, caret: 'hide' })
    execFileSync('cwebp', ['-quiet', '-near_lossless', '60', '-m', '6', png, '-o', join(OUT, `connect-${scheme}.webp`)])
  }
})

// The picture that a link to the repository shows (GitHub › Settings › Social preview): 1280 by 640.
test('social', async ({ page }) => {
  const hero = `data:image/webp;base64,${readFileSync(join(OUT, 'hero-light.webp')).toString('base64')}`
  const font = `data:font/woff2;base64,${readFileSync(join(ROOT, 'client/theme/fonts/InterVariable.woff2')).toString('base64')}`
  await page.setViewportSize({ width: 640, height: 320 })
  await page.setContent(`<style>
    @font-face { font-family: Inter; src: url(${font}); font-weight: 100 900 }
    body { margin: 0; width: 640px; height: 320px; overflow: hidden; background: #b5532d; color: #fff; font-family: Inter }
    h1 { position: absolute; left: 36px; top: 58px; margin: 0; font-size: 38px; font-weight: 650; letter-spacing: -.035em }
    p { position: absolute; left: 36px; top: 118px; width: 186px; margin: 0; font-size: 17px; line-height: 1.4; font-weight: 450 }
    img { position: absolute; left: 254px; top: 40px; width: 560px; border-radius: 9px; box-shadow: 0 14px 40px rgb(60 20 5 / .45) }
  </style><h1>agentloft</h1><p>Your coding agents side by side, with your files, terminals and web pages.</p><img src="${hero}">`)
  await page.evaluate(async () => void (await document.fonts.ready))
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(OUT, 'social.png') })
})
