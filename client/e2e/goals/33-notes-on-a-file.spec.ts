// Goal 33: a file open in an overlay is discussed with an agent (ADR 0061). The person selects text and writes notes, and one
// about the whole file; Send saves the file, gives the agent all of it as their own request, closes the overlay and shows
// the agent's tab. What is not sent stays with the file. A file in a tab has none of this.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { approveBundled, BUNDLED, BUNDLED_ROOTS, openAgent, standInLog, standInSessions, typeLine, untilStatus } from './agent-helpers.ts'
import { choose, row, said, shown, text } from './files-helpers.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject, topTab } from './layout-helpers.ts'

test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

const RETRY = `// Tries a webhook again, later each time.
import { post } from './post.ts'

export async function retry(url: string, body: unknown) {
  // seconds
  for (const wait of [1, 5, 15, 60]) {
    if (await post(url, body)) return true
    await sleep(wait * 1000)
  }
  return false
}
`

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
  owner = await daemon.owner()
})
test.afterAll(async () => {
  await daemon?.stop()
})

const over = (page: Page) => page.locator('dialog.ovl[open]')
const notes = (page: Page) => over(page).getByRole('complementary', { name: 'Notes' })
const whole = (page: Page) => notes(page).getByRole('textbox', { name: 'On the whole file' })
const box = (page: Page) => over(page).getByRole('group', { name: 'New note' })
const addNote = (page: Page) => over(page).getByRole('group', { name: 'Selected text' }).getByRole('button', { name: /^Add note/ })
const send = (page: Page, to: string) => over(page).getByRole('button', { name: `Send to ${to}`, exact: true })
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) })

let n = 0
let approved = false
/** A project with Claude in a tab, and `src/retry.ts` open in an overlay over it. */
async function at(page: Page) {
  const name = `notes${++n}`
  const { project } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'src'), { recursive: true })
  writeFileSync(join(folder, 'src/retry.ts'), RETRY)
  writeFileSync(join(folder, 'README.md'), 'Read me')
  const client: Client = await daemon.trusted()
  if (approved) for (const { plugin } of BUNDLED) await client.call('plugin.enable', { plugin, project, on: true })
  else await approveBundled(daemon, [project])
  approved = true
  const claude = await openAgent(client, project, 'claude', 'Fix the webhooks')
  await untilStatus(client, claude, 'waiting')
  const session = standInSessions(daemon).at(-1)!
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  await topTab(page, 'Fix the webhooks').click()
  await row(page, 'src').click()
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(text(page)).toContainText('Tries a webhook')
  await expect(over(page)).toBeVisible()
  return {
    project,
    folder,
    client,
    claude,
    pasted: () => standInLog(daemon, session, 'paste.log').flatMap((l) => ('paste' in l ? [String(l.paste)] : [])),
    log: () => standInLog(daemon, session, 'paste.log'),
  }
}

/** Drags the mouse over `words` of one line, whatever colours it is drawn in. */
async function select(page: Page, words: string) {
  const line = shown(page).locator('.cm-line', { hasText: words })
  const frame = (await (await page.locator('.vframe[data-file]:not([hidden]) iframe').elementHandle())!.contentFrame())!
  // The panel beside it opens in a moment: the text stays put between two reads.
  await expect(async () => {
    const was = await line.boundingBox()
    await page.waitForTimeout(150)
    expect(await line.boundingBox()).toEqual(was)
  }).toPass()
  const r = await line.evaluate((el, what) => {
    const range = document.createRange()
    let left = el.textContent!.indexOf(what)
    let end = left + what.length
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
      if (left >= 0 && left < t.length) range.setStart(t, left)
      if (end > 0 && end <= t.length) range.setEnd(t, end)
      left -= t.length
      end -= t.length
    }
    const b = range.getBoundingClientRect()
    return { x1: b.left + 1, x2: b.right - 1, y: b.top + b.height / 2 }
  }, words)
  const page0 = (await (await frame.frameElement()).boundingBox())!
  await page.mouse.move(page0.x + r.x1, page0.y + r.y)
  await page.mouse.down()
  await page.mouse.move(page0.x + r.x2, page0.y + r.y, { steps: 6 })
  await page.mouse.up()
}

async function note(page: Page, on: string, words: string) {
  await select(page, on)
  await addNote(page).click()
  await expect(box(page).getByRole('textbox')).toBeFocused()
  await page.keyboard.type(words)
  await page.keyboard.press('Enter')
  await expect(box(page)).toHaveCount(0)
}

test('notes on passages and one on the whole file go to the agent as the person’s request, and the overlay closes', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  await expect(notes(page)).toBeHidden()
  await shot(page, '1-open')
  await select(page, '[1, 5, 15, 60]')
  await expect(addNote(page)).toBeVisible()
  await shot(page, '2-selected')
  await addNote(page).click()
  await expect(box(page).getByRole('textbox')).toBeFocused()
  await expect(box(page).getByRole('button', { name: 'Add note' })).toBeDisabled()
  await page.keyboard.type('Add some jitter?')
  await shot(page, '3-writing')
  await page.keyboard.press('Enter')
  await expect(notes(page)).toBeVisible()
  await expect(notes(page).getByText('Line 6', { exact: true })).toBeVisible()
  await expect(shown(page).locator('.al-note')).toHaveText('[1, 5, 15, 60]')
  await expect(shown(page).locator('.al-num')).toHaveText('1')

  // An earlier line's note comes first, whenever it was written; the key does the same as the button.
  await select(page, "import { post } from './post.ts'")
  await expect(addNote(page)).toBeVisible()
  await page.keyboard.press('Control+Alt+KeyM')
  await expect(box(page).getByRole('textbox')).toBeFocused()
  await page.keyboard.type('Why our own?')
  await page.keyboard.press('Enter')
  await expect(notes(page).locator('.ln')).toHaveText(['Line 2', 'Line 6'])

  // A note goes along with its text, and what is typed is saved before anything is sent.
  await shown(page).locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('// Mine\n')
  await expect(notes(page).locator('.ln')).toHaveText(['Line 3', 'Line 7'])

  // With nothing selected the key goes to the comment on the whole file.
  await page.keyboard.press('Control+Alt+KeyM')
  await expect(whole(page)).toBeFocused()
  await page.keyboard.type('Do we need our own retry?')
  await expect(over(page).getByRole('button', { name: 'Notes 3' })).toHaveAttribute('aria-expanded', 'true')
  await shot(page, '4-notes')
  await send(page, 'Fix the webhooks').click()
  await expect(over(page)).toHaveCount(0)
  await expect(topTab(page, 'Fix the webhooks')).toHaveAttribute('aria-selected', 'true')
  await expect(said(page)).toContainText('Your notes are with “Fix the webhooks”')
  await shot(page, '5-sent')
  await expect.poll(p.pasted).toHaveLength(1)
  expect(p.pasted()[0]!.trimEnd()).toBe(`My notes on the file src/retry.ts

On the whole file: Do we need our own retry?

1. Line 3:
   > import { post } from './post.ts'
   Note: Why our own?

2. Line 7:
   > [1, 5, 15, 60]
   Note: Add some jitter?`)
  expect(JSON.stringify(p.log())).toContain('These are my notes on src/retry.ts. Please go through each one.')
  expect(readFileSync(join(p.folder, 'src/retry.ts'), 'utf8')).toBe(`// Mine\n${RETRY}`)
  // The file is closed, and has no notes any more.
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(text(page)).toContainText('Mine')
  await expect(over(page).getByRole('button', { name: 'Notes', exact: true })).toBeVisible()
  await expect(notes(page)).toBeHidden()
})

test('notes that are not sent stay with the file, and move with it to a tab only out of sight', async ({ page }) => {
  test.setTimeout(60_000)
  await at(page)
  await send(page, 'Fix the webhooks').click({ force: true })
  await expect(said(page)).toContainText('Write a note first')
  await expect(whole(page)).toBeFocused()
  await note(page, 'return true', 'And log it')
  await note(page, 'return false', 'Throw')
  await notes(page).getByRole('button', { name: 'Edit note 2' }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Throw here')
  await page.keyboard.press('Enter')
  await expect(notes(page).locator('.card p')).toHaveText(['And log it', 'Throw here'])
  await notes(page).getByRole('button', { name: 'Remove note 1' }).click()
  await expect(notes(page).locator('.card')).toHaveCount(1)
  await said(page).getByRole('button', { name: 'Undo' }).click()
  await expect(notes(page).locator('.card p')).toHaveText(['And log it', 'Throw here'])
  // Esc leaves the field, then the file.
  await whole(page).focus()
  await page.keyboard.press('Escape')
  await expect(over(page)).toBeVisible()
  await expect(shown(page).locator('.cm-content')).toBeFocused()
  await over(page).getByRole('button', { name: 'Close retry.ts' }).click()
  await expect(said(page)).toContainText('Your 2 notes are kept: open retry.ts again to go on')
  await expect(over(page)).toHaveCount(0)
  await page.reload()
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(text(page)).toContainText('Tries a webhook')
  await expect(notes(page).locator('.card p')).toHaveText(['And log it', 'Throw here'])
  await expect(shown(page).locator('.al-note')).toHaveCount(2)
  // The number beside the line, and the quote in the list, show each other.
  await notes(page).getByRole('button', { name: 'Hide the notes' }).click()
  await shown(page).locator('.al-num').first().click()
  await expect(notes(page)).toBeVisible()
  await notes(page).getByRole('button', { name: 'return false' }).click()
  await expect(shown(page).locator('.al-flash')).toHaveText('return false')
  await over(page).getByRole('button', { name: 'Move to a tab' }).click()
  await expect(over(page)).toHaveCount(0)
  await expect(text(page)).toContainText('Tries a webhook')
  await expect(page.getByRole('complementary', { name: 'Notes' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Notes/ })).toHaveCount(0)
  await expect(shown(page).locator('.al-note, .al-num')).toHaveCount(0)
})

test('a file moved from a tab into an overlay takes notes there, and none once it is back in a tab', async ({ page }) => {
  test.setTimeout(60_000)
  // The page is there before its pane has read what the file is, as with a big one or on a busy computer.
  let slow = false
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      const facts = String(m).includes('"files.read"') && !String(m).includes('"form"')
      if (slow && facts) setTimeout(() => server.send(m), 1500)
      else server.send(m)
    })
  })
  await at(page)
  slow = true
  const toTab = async () => {
    await over(page).getByRole('button', { name: 'Move to a tab' }).click()
    await expect(over(page)).toHaveCount(0)
    await expect(text(page)).toContainText('Tries a webhook')
  }
  const none = async () => {
    await expect(shown(page).locator('.al-note, .al-num')).toHaveCount(0)
    await select(page, 'return true')
    await page.waitForTimeout(2000)
    await expect(shown(page).locator('.al-note, .al-num')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Add note/ })).toHaveCount(0)
  }
  await toTab()
  await none()
  await topTab(page, 'retry.ts').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to an overlay' }).click()
  await expect(over(page)).toBeVisible()
  await expect(text(page)).toContainText('Tries a webhook')
  await note(page, 'return true', 'And log it')
  await expect(shown(page).locator('.al-note')).toHaveText('return true')
  await expect(notes(page).locator('.card p')).toHaveText(['And log it'])
  await toTab()
  await expect(said(page)).toContainText('Your note is kept for the next time it is in an overlay')
  await none()
})

test('a busy agent gets them when it waits; taken back before that, they are on the file again', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  await typeLine(p.client, p.claude, 'sleep 600000')
  await untilStatus(p.client, p.claude, 'busy')
  await note(page, 'return true', 'And log it')
  await page.keyboard.press('Control+Alt+KeyM')
  await page.keyboard.type('All fine')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(over(page)).toHaveCount(0)
  await expect(said(page)).toContainText('Your notes wait for “Fix the webhooks”')
  await page.getByRole('button', { name: 'Don’t send it' }).click()
  await expect(said(page)).toContainText('Your notes are back on retry.ts')
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(notes(page).locator('.card p')).toHaveText(['And log it'])
  await expect(whole(page)).toHaveValue('All fine')
  expect(p.pasted()).toEqual([])
})

test('▾ picks another agent', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  const codex = await openAgent(p.client, p.project, 'codex', 'Second opinion')
  await untilStatus(p.client, codex, 'waiting')
  const second = standInSessions(daemon).at(-1)!
  await whole(page).or(over(page).getByRole('button', { name: 'Notes', exact: true })).first().click()
  await whole(page).fill('Is this right?')
  await over(page).getByRole('button', { name: 'Choose where to send' }).click()
  const picker = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(picker).toContainText('These are your notes on the file.')
  await expect(picker.getByRole('radio', { name: /Fix the webhooks/ })).toBeChecked()
  await picker.getByRole('radio', { name: /Second opinion/ }).check()
  await shot(page, 'picker')
  await page.waitForTimeout(1100)
  await picker.getByRole('button', { name: 'Send to Second opinion' }).click()
  await expect(over(page)).toHaveCount(0)
  await expect(topTab(page, 'Second opinion')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => standInLog(daemon, second, 'paste.log').some((l) => String(l.paste ?? '').includes('Is this right?'))).toBe(true)
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the bar, the list and the fields are accessible, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await at(page)
    await note(page, 'return true', 'And log it')
    const check = async (what: string) => {
      const found = await new AxeBuilder({ page }).include('dialog.ovl').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
      expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`), what).toEqual([])
    }
    await select(page, 'return false')
    await expect(addNote(page)).toBeVisible()
    await check('selected')
    await addNote(page).click()
    await expect(box(page)).toBeVisible()
    await shot(page, `writing-${colorScheme}`)
    await check('writing')
    await page.keyboard.press('Escape')
    await expect(shown(page).locator('.cm-content')).toBeFocused()
    await over(page).getByRole('button', { name: 'Choose where to send' }).click()
    await page.waitForTimeout(1200)
    await check('the picker')
  })
}

test('what is typed and cannot be saved holds the notes back, and the notice says so', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  await note(page, 'return true', 'And log it')
  await shown(page).locator('.cm-line').first().click()
  chmodSync(join(p.folder, 'src/retry.ts'), 0o444)
  chmodSync(join(p.folder, 'src'), 0o555)
  try {
    await page.keyboard.type('x')
    await send(page, 'Fix the webhooks').click()
    await expect(over(page)).toContainText('What you typed in the file could not be saved. Your notes are all here.')
    await expect(notes(page).locator('.card')).toHaveCount(1)
    await shot(page, 'not-saved')
  } finally {
    chmodSync(join(p.folder, 'src'), 0o755)
    chmodSync(join(p.folder, 'src/retry.ts'), 0o644)
  }
  expect(p.pasted()).toEqual([])
  // Written with the main key and Enter, a note goes at once with the others.
  await select(page, 'return false')
  await addNote(page).click()
  await page.keyboard.type('Throw')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(over(page)).toHaveCount(0)
  await expect.poll(() => p.pasted().join()).toMatch(/And log it[^]*Throw/)
})

test('narrow: the notes go under the text, and what else there is goes into a menu', async ({ page }) => {
  await at(page)
  await page.setViewportSize({ width: 620, height: 800 })
  await note(page, 'return true', 'And log it')
  await expect(async () => {
    const above = (await shown(page).locator('.cm-scroller').boundingBox())!
    const under = (await notes(page).boundingBox())!
    expect(under.y).toBeGreaterThanOrEqual(above.y + above.height - 1)
    expect((await notes(page).locator('.card').boundingBox())!.width).toBeGreaterThan(under.width * 0.9)
  }).toPass()
  await shot(page, 'narrow')
  await over(page).getByRole('button', { name: 'More for retry.ts' }).click()
  await over(page).getByRole('menuitem', { name: 'Move to a tab' }).click()
  await expect(over(page)).toHaveCount(0)
})

test('a file whose page takes no notes has the comment on all of it', async ({ page }) => {
  const p = await at(page)
  await over(page).getByRole('button', { name: 'Close retry.ts' }).click()
  writeFileSync(join(p.folder, 'pic.bin'), Buffer.alloc(900))
  await choose(page, 'pic.bin', 'Open in an overlay')
  await expect(over(page).getByRole('button', { name: 'Close pic.bin' })).toBeVisible()
  await page.keyboard.press('Control+Alt+KeyM')
  await expect(whole(page)).toBeFocused()
  await expect(notes(page)).toContainText('What shows this file marks no text.')
})

test('a file that is out of sight with the overlays comes up when it is opened again', async ({ page }) => {
  await at(page)
  await page.mouse.click(5, 400)
  await expect(over(page)).toHaveCount(0)
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(over(page)).toBeVisible()
})

test('a note half written goes on after the overlays were hidden, with the keys', async ({ page }) => {
  await at(page)
  await select(page, 'return true')
  await addNote(page).click()
  await page.keyboard.type('And ')
  await page.mouse.click(5, 400)
  await expect(over(page)).toHaveCount(0)
  await choose(page, 'retry.ts', 'Open in an overlay')
  await expect(box(page).getByRole('textbox')).toBeFocused()
  await page.keyboard.type('log it')
  await page.keyboard.press('Enter')
  await expect(notes(page)).toContainText('And log it')
})

test('two windows that send the same notes send them once', async ({ page, context }) => {
  const p = await at(page)
  await note(page, 'return true', 'And log it')
  const other = await context.newPage()
  await other.goto(page.url())
  await choose(other, 'retry.ts', 'Open in an overlay')
  await expect(over(other)).toBeVisible()
  await expect(notes(other)).toContainText('And log it')
  const to = [page, other].map((w) => send(w, 'Fix the webhooks'))
  await Promise.all(to.map((b) => b.dispatchEvent('click')))
  // Whichever was first has them sent; the other one finds none, and says so if its press came to that.
  await expect.poll(p.pasted).toHaveLength(1)
  for (const w of [page, other]) await expect(over(w).getByRole('button', { name: 'Notes 1' })).toHaveCount(0)
  await page.waitForTimeout(1000)
  expect(p.pasted()).toHaveLength(1)
})
