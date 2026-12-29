// The screenshots of the bundled Editor, Files and Latest reply: the running app over a made-up shop, with the stand-in
// as its agent. Nothing in them may name this computer or its person.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { PluginId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, STAND_IN, type Daemon } from '../fixture.ts'
import { approveBundled, BUNDLED_ROOTS, openAgent, standInSessions, turn, untilStatus, selectText } from '../goals/agent-helpers.ts'
import { row, text } from '../goals/files-helpers.ts'
import { expect, test } from '../goals/helpers.ts'
import { freshProject, topTab } from '../goals/layout-helpers.ts'
import { ownSettings, paneOf, signIn } from '../pages.ts'

const RETRY = `import { delay } from '../lib/time'
import type { Delivery, Send } from './types'

/** Seconds between the tries of one delivery. */
const STEPS = [1, 5, 15, 60, 300]

/** Sends a webhook until the shop's server answers, or the steps run out. */
export async function retry(delivery: Delivery, send: Send) {
  // The same key on every try, so the server can tell a repeat from an order.
  const key = delivery.key ?? crypto.randomUUID()

  for (const seconds of STEPS) {
    const answer = await send({ ...delivery, key })
    if (answer.ok) return { ok: true, tries: delivery.tries }

    // A refusal is an answer too: only a server that is busy is asked again.
    if (answer.status < 500) return { ok: false, tries: delivery.tries }

    delivery.tries += 1
    await delay(jitter(seconds) * 1000)
  }

  return { ok: false, tries: delivery.tries }
}

/** Up to a fifth longer, so that a thousand deliveries do not come back at once. */
function jitter(seconds: number) {
  return seconds * (1 + Math.random() / 5)
}
`

const README = `# Harbor

The shop: its pages, its payments and the webhooks it sends.

## Start it

    npm install
    npm run dev

The shop is then at port 4321, with ten made-up products and a test card that always pays.

## Where things are

- \`src/cart\`: the cart and its totals
- \`src/payments\`: paying, refunds and the bank's answers
- \`src/webhooks\`: telling other systems about an order, with tries again
- \`docs\`: how we release, and what we decided

## Before a release

1. Run the tests of the payments against the test bank.
2. Read \`docs/release.md\` to the end.
3. Ship before noon, never on a Friday.
`

const REPLY = `The webhook is sent twice because each try makes a **new key**, so the server cannot tell a repeat from a new order.

## What happens

1. The first try reaches the server, which saves the order.
2. The answer comes back too late, and \`retry()\` counts it as lost.
3. The second try has another key, so the order is saved again.

## What I changed

- One key is made per delivery, in \`src/webhooks/retry.ts\`, and every try sends it.
- An answer below 500 ends the tries: a refusal is an answer too.

\`\`\`ts
const key = delivery.key ?? crypto.randomUUID()
\`\`\`

All 48 tests pass, two of them new. The older double orders stay as they are: shall I list them for you?`

const FILES: Record<string, string> = {
  'README.md': README,
  'package.json': '{\n  "name": "harbor",\n  "private": true\n}\n',
  '.gitignore': 'node_modules\n*.log\n',
  'design/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  'design/shop.png': '',
  'docs/release.md': '# How we release\n',
  'docs/decisions.md': '# What we decided\n',
  'src/cart/cart.ts': 'export {}\n',
  'src/cart/totals.ts': 'export {}\n',
  'src/lib/time.ts': 'export {}\n',
  'src/payments/bank.ts': 'export {}\n',
  'src/payments/pay.ts': 'export {}\n',
  'src/payments/refund.ts': 'export {}\n',
  'src/webhooks/queue.ts': 'export {}\n',
  'src/webhooks/retry.test.ts': 'export {}\n',
  'src/webhooks/retry.ts': RETRY,
  'src/webhooks/types.ts': 'export {}\n',
}

let daemon: Daemon
let project: ProjectId
let fakes: string
test.beforeAll(async () => {
  fakes = mkdtempSync('/tmp/al-e2e-fakes-')
  const script = join(fakes, 'script.json')
  writeFileSync(script, JSON.stringify({ turns: [{ reply: REPLY }] }))
  // The stand-in as Claude Code, with its one answer given: never the real one.
  writeFileSync(join(fakes, 'claude'), `#!/bin/sh\nexec '${STAND_IN}' --as claude --state "$HOME/../stand-in" --script '${script}' "$@"\n`)
  chmodSync(join(fakes, 'claude'), 0o755)
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS }, fakes: [fakes] })
  const owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
  for (const [path, words] of Object.entries(FILES)) {
    mkdirSync(join(daemon.home, 'harbor', path, '..'), { recursive: true })
    writeFileSync(join(daemon.home, 'harbor', path), words)
  }
  await approveBundled(daemon, [project])
  const { stage } = await owner.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.reply' as PluginId } })
  await owner.call('plugin.approve', { stage, enableIn: project })
})
test.afterAll(async () => {
  await daemon?.stop()
  if (fakes) rmSync(fakes, { recursive: true, force: true })
})

/** The picture, once the page's words are drawn in their own fonts. */
async function shoot(page: Page, plugin: string) {
  await page.evaluate(async () => void (await document.fonts.ready))
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(BUNDLED_ROOTS[0]!, plugin, 'screenshot.png'), caret: 'hide' })
}

async function at(page: Page, path = '') {
  await ownSettings(page.context(), { scheme: 'light' })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}${path}`)
}

test('Editor', async ({ page }) => {
  const owner = await daemon.trusted()
  const file = async (path: string) => paneOf(await owner.call('files.open', { project, path, keep: true }))
  await file('docs/release.md')
  const retry = await file('src/webhooks/retry.ts')
  await at(page, `/f/${retry}`)
  // The file alone, without the tree beside it.
  await page.getByRole('button', { name: 'Left panel', exact: true }).click()
  await topTab(page, 'retry.ts').click()
  await expect(text(page)).toContainText('jitter')
  await text(page).getByText('delivery.tries += 1').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('tries')
  await shoot(page, 'agentloft.editor')
})

test('Files', async ({ page }) => {
  await at(page)
  for (const name of ['src', 'webhooks', 'payments', 'cart', 'docs', 'design']) await row(page, name).click()
  await row(page, 'README.md').click()
  await expect(text(page)).toContainText('Before a release')
  await page.mouse.move(900, 700)
  await shoot(page, 'agentloft.files')
})

test('Latest reply', async ({ page }) => {
  const owner = await daemon.trusted()
  const lead = await openAgent(owner, project, 'claude', 'payments')
  await untilStatus(owner, lead, 'waiting')
  await turn(owner, daemon, lead, standInSessions(daemon).at(-1)!, 'Why is the webhook sent twice?')
  await at(page, `/t/${lead}`)
  await expect(topTab(page, 'payments')).toBeVisible()
  await page.getByRole('main').locator('.xterm').hover()
  await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  await expect(page.getByRole('dialog').locator('iframe').contentFrame().locator('body')).toContainText('shall I list them')
  const frame = (await (await page.getByRole('dialog').locator('iframe').contentFrame().locator('html').elementHandle())!.ownerFrame())!
  await selectText(page, frame, 'An answer below 500 ends the tries')
  await frame.locator('#sel-note').click()
  await frame.getByRole('textbox', { name: 'Your note' }).fill('Also a 429? That server only asks us to wait.')
  await frame.locator('#nb-add').click()
  if (await frame.getByRole('button', { name: 'Close notes' }).isHidden()) await frame.locator('#notes-btn').click()
  await page.mouse.move(1270, 790)
  await shoot(page, 'agentloft.reply')
})
