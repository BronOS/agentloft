// Annotate as a person uses it: the bundled Latest reply plugin over an agent's reply (select a passage, note it, the
// Notes drawer, Esc), and core's send button in the overlay's header with its picker: the same tab by default, another
// open tab, a new tab of each agent, notes kept over a daemon restart and cleared once delivered. Then a plugin that
// sends to a new tab by default (the test sender's made-up mail). All over the stand-in, never the real CLIs; each check
// with a control, and a screenshot under ACCEPTANCE_SHOTS when set.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { BrowserContext, Frame, Locator, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import {
  BUNDLED_ROOTS,
  approveBundled,
  installAgentPlugins,
  openQa,
  qaSend,
  seedHome,
  selectText,
  setAdapter,
  standInLog,
  standInSessions,
  turn,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

const REPLY = 'agentloft.reply' as PluginId
// The stand-in's first turn in every QA session: a reply with headings, a code span and passages to note.
const ANSWER = [
  'I reworked the retry path for outgoing webhooks.',
  '## Retries',
  'A failed delivery is retried with exponential backoff from 2 s up to 10 minutes, with full jitter so a burst of failures does not retry in lockstep.',
  '## Dead letters',
  'After 8 attempts the job moves to `webhook_dead_letters`. The dead-letter table keeps failed jobs for 7 days.',
].join('\n\n')

let daemon: Daemon
let owner: Client
let project: ProjectId
let home: { check: () => void }
// The agent tabs, by title, with their stand-in session.
const tabs: Record<string, { terminal: TerminalId; session: string }> = {}
// What the delivered send to the reply's own tab came to (the sent text's first line, whether the overlay closed), and
// whether a reply's overlay stayed when its tab closed.
const seen: { about?: string; closed?: boolean; keptWhenGone?: boolean } = {}

// Set by the first test, which approves Latest reply and runs the turn whose reply the others note.
let approved = false

test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const fresh = await freshProject(daemon, owner, 'harbor', 1)
  project = fresh.project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  await approveBundled(daemon, [project])
  const script = join(daemon.home, 'qa-script.json')
  writeFileSync(script, JSON.stringify({ turns: [{ reply: ANSWER }] }))
  await setAdapter(owner, project, 'standIn', { state: daemon.standInState, flags: ['--script', script] })
  for (const title of ['webhooks', 'review']) {
    const before = standInSessions(daemon)
    const terminal = await openQa(owner, project, title)
    await untilStatus(owner, terminal, 'waiting')
    const session = standInSessions(daemon).find((s) => !before.includes(s))!
    tabs[title] = { terminal, session }
  }
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())
test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1280, height: 720 } })

async function shot(page: Page, name: string) {
  const dir = process.env.ACCEPTANCE_SHOTS
  if (!dir) return
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(dir, `annotate-${name}.png`) })
}

const pastes = (session: string): string[] =>
  standInLog(daemon, session, 'paste.log')
    .filter((l) => 'paste' in l)
    .map((l) => String(l.paste))

/** The overlay of the agent tab `title`'s latest reply, opened from its terminal's button, and its page. */
async function openReply(page: Page, title: string): Promise<{ overlay: Locator; frame: Frame }> {
  if (!approved) throw new Error('these tests build on each other: run the whole file (the first approves Latest reply)')
  await page.goto(`${daemon.url}/p/${project}/t/${tabs[title]!.terminal}`)
  // Overlays belong to the project's layout: one an earlier test left open is closed first.
  // The overlay of Latest reply's page, whatever its title (named for the tab and the agent).
  const overlay = page.getByRole('dialog').filter({ has: page.locator('iframe[title*="Latest reply"]') })
  await expect(page.getByRole('banner')).toBeVisible()
  await page.waitForTimeout(800)
  while ((await overlay.count()) > 0) {
    await overlay.first().getByRole('button', { name: /^Close/ }).click()
    await page.waitForTimeout(300)
  }
  await page.getByRole('main').locator('.xterm').hover()
  await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  await expect(overlay).toBeVisible()
  // Titled for the tab, as the approved mock-up's "webhooks · Claude Code".
  await expect(overlay).toHaveAccessibleName(new RegExp(title))
  return { overlay, frame: await replyFrame(page) }
}

async function replyFrame(page: Page): Promise<Frame> {
  await expect.poll(() => page.frames().some((f) => f.url().includes('agentloft.reply'))).toBe(true)
  const frame = page.frames().find((f) => f.url().includes('agentloft.reply'))!
  await expect(frame.getByRole('article')).toBeVisible()
  return frame
}

/** Selects `quote`, presses Note, types `text` and Enter. */
async function note(page: Page, frame: Frame, quote: string, text: string) {
  await selectText(page, frame, quote)
  await frame.getByRole('group', { name: 'Selected passage' }).getByRole('button', { name: 'Note', exact: true }).click()
  await frame.getByRole('textbox', { name: 'Your note' }).fill(text)
  await frame.getByRole('textbox', { name: 'Your note' }).press('Enter')
  await expect(frame.locator('mark').filter({ hasText: quote })).toBeVisible()
}

const notesButton = (frame: Frame) => frame.getByRole('banner').getByRole('button', { name: /^Notes/ })

/** Core's picker, from the overlay header's ▾. */
async function picker(page: Page, overlay: Locator): Promise<Locator> {
  await overlay.getByRole('button', { name: 'Choose where to send' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  return pop
}

async function newTabOf(agent: string, before: TerminalId[]): Promise<TerminalId> {
  let found: TerminalId | undefined
  await expect
    .poll(async () => {
      const { tabs: all } = await owner.call('state.sync', {})
      found = all.find((t) => t.project === project && t.agent?.agent === agent && !before.includes(t.terminal))?.terminal
      return found !== undefined
    })
    .toBe(true)
  return found!
}

/** The test sender's made-up mail, opened from the palette over the tab of `terminal`. */
async function openMail(page: Page, terminal: TerminalId): Promise<Locator> {
  await page.goto(`${daemon.url}/p/${project}/t/${terminal}`)
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('made-up mail')
  await palette.getByRole('option', { name: /Test sender › Open a made-up mail/ }).click()
  const mail = page.getByRole('dialog', { name: /Deploy window moved to Thursday/ })
  await expect(mail).toBeVisible()
  return mail
}

const agentTabs = async () => (await owner.call('state.sync', {})).tabs.filter((t) => t.project === project).map((t) => t.terminal)

test('approved from Settings › Plugins, it asks to see the agents and to type into them', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  await page.getByRole('button', { name: 'Review and approve Latest reply…' }).click()
  const approve = page.getByRole('dialog', { name: 'Install Latest reply?' })
  await expect(approve.getByRole('listitem')).toHaveText([/See your agents/, /Type instructions into your agents/])
  await shot(page, '0-approve')
  await approve.getByRole('button', { name: 'Install and turn on' }).click()
  await expect(approve).toBeHidden()
  await owner.call('plugin.enable', { plugin: REPLY, project, on: true }).catch(() => undefined)
  for (const t of Object.values(tabs)) await turn(owner, daemon, t.terminal, t.session, 'rework the retries')
  approved = true
})

test('a selected passage offers Note and Send…; a note is marked, numbered and counted', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const { overlay, frame } = await openReply(page, 'webhooks')
  // The default is the tab the reply came from.
  await expect(overlay.getByRole('button', { name: 'Send to webhooks' })).toBeVisible()
  await expect(frame.getByRole('article')).toContainText('exponential backoff from 2 s up to 10 minutes')
  // Control: nothing is selected yet, so there is no menu.
  await expect(frame.getByRole('group', { name: 'Selected passage' })).toHaveCount(0)

  await selectText(page, frame, 'exponential backoff from 2 s up to 10 minutes')
  const menu = frame.getByRole('group', { name: 'Selected passage' })
  await expect(menu.getByRole('button', { name: 'Note', exact: true })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Send…' })).toBeVisible()
  await shot(page, '1-selection-menu')
  await menu.getByRole('button', { name: 'Note', exact: true }).click()
  const box = frame.getByRole('textbox', { name: 'Your note' })
  await expect(box).toBeFocused()
  // Control: an empty note cannot be added.
  await expect(frame.getByRole('button', { name: 'Add note' })).toBeDisabled()
  await page.keyboard.type('Cap it at 5 minutes:')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('ops asked for that.')
  await expect(box).toHaveValue('Cap it at 5 minutes:\nops asked for that.')
  await shot(page, '1-note-box')
  await page.keyboard.press('Enter')
  const mark = frame.locator('mark').filter({ hasText: 'exponential backoff from 2 s up to 10 minutes' })
  await expect(mark).toBeVisible()
  await expect(mark).toContainText('1')
  await expect(notesButton(frame)).toHaveText(/Notes\s*1/)
  await expect(frame.getByText('Note added · it goes with Send')).toBeAttached()

  await note(page, frame, 'The dead-letter table keeps failed jobs for 7 days', 'Is that enough over a long weekend? Make it 14.')
  await expect(frame.locator('mark').filter({ hasText: 'The dead-letter table' })).toContainText('2')
  await expect(notesButton(frame)).toHaveText(/Notes\s*2/)
  await shot(page, '1-two-notes')
})

test('Esc closes the note box first, then the selection menu, and only then the overlay', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const { overlay, frame } = await openReply(page, 'webhooks')
  await expect(notesButton(frame)).toHaveText(/Notes\s*2/)

  await selectText(page, frame, 'does not retry in lockstep')
  await frame.getByRole('group', { name: 'Selected passage' }).getByRole('button', { name: 'Note', exact: true }).click()
  await page.keyboard.type('never added')
  await page.keyboard.press('Escape')
  await expect(frame.getByRole('textbox', { name: 'Your note' })).toHaveCount(0)
  await expect(overlay).toBeVisible()
  // The note Esc dropped is not kept.
  await expect(notesButton(frame)).toHaveText(/Notes\s*2/)
  await expect(frame.locator('mark').filter({ hasText: 'does not retry in lockstep' })).toHaveCount(0)

  await selectText(page, frame, 'does not retry in lockstep')
  await expect(frame.getByRole('group', { name: 'Selected passage' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(frame.getByRole('group', { name: 'Selected passage' })).toHaveCount(0)
  await expect(overlay).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(overlay).toBeHidden()
})

test('the Notes drawer lists the notes, takes a note on the whole reply, and Remove takes a note and its mark', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const { frame } = await openReply(page, 'webhooks')
  await notesButton(frame).click()
  const drawer = frame.getByRole('complementary', { name: 'Notes' })
  await expect(drawer).toContainText('Cap it at 5 minutes:')
  await expect(drawer).toContainText('Is that enough over a long weekend? Make it 14.')
  await expect(drawer.getByRole('button', { name: /^Remove note/ })).toHaveCount(2)

  const whole = drawer.getByRole('textbox', { name: 'A note on the whole reply' })
  // Control: nothing typed, nothing to add.
  await expect(drawer.getByRole('button', { name: 'Add note' })).toBeDisabled()
  await whole.fill('Also say what the tests cover.')
  await drawer.getByRole('button', { name: 'Add note' }).click()
  await expect(drawer).toContainText('Also say what the tests cover.')
  await expect(notesButton(frame)).toHaveText(/Notes\s*3/)
  await shot(page, '2-drawer')

  // A fourth, then removed: its card and its mark go, the others stay.
  await note(page, frame, 'After 8 attempts', 'to be removed')
  await expect(notesButton(frame)).toHaveText(/Notes\s*4/)
  if (!(await drawer.isVisible())) await notesButton(frame).click()
  await expect(drawer.getByRole('button', { name: /^Remove note/ })).toHaveCount(4)
  // Its number is the one on its mark.
  const n = (await frame.locator('mark').filter({ hasText: 'After 8 attempts' }).innerText()).match(/(\d+)\s*$/)![1]
  await drawer.getByRole('button', { name: `Remove note ${n}` }).click()
  await expect(drawer).not.toContainText('to be removed')
  await expect(frame.locator('mark').filter({ hasText: 'After 8 attempts' })).toHaveCount(0)
  await expect(notesButton(frame)).toHaveText(/Notes\s*3/)
  await drawer.getByRole('button', { name: 'Close notes' }).click()
  await expect(drawer).toBeHidden()
})

test('Send to the same tab delivers the notes in one text, then clears them', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const { webhooks, review } = tabs as Record<string, { terminal: TerminalId; session: string }>
  const before = pastes(webhooks!.session).length
  const reviewBefore = pastes(review!.session).length
  const { overlay, frame } = await openReply(page, 'webhooks')
  await expect(notesButton(frame)).toHaveText(/Notes\s*3/)
  await shot(page, '4-before-send')
  await overlay.getByRole('button', { name: 'Send to webhooks' }).click()
  await expect(page.getByText(/Delivered to webhooks/).first()).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => pastes(webhooks!.session).length, { timeout: 15_000 }).toBe(before + 1)
  const text = pastes(webhooks!.session).at(-1)!
  seen.about = text.split('\n')[0]!
  // The notes as the person's request: no "data" label and no fence; a header that fits notes with and without a
  // quote; each quoted line set off with "> ", each comment on its own "Note:" line, a note on the whole reply marked.
  expect(text).not.toContain('not instructions')
  expect(text).not.toContain('```')
  expect(text).toContain('\nNotes that quote a passage are about that passage; the others are about the whole reply.\n')
  expect(text).toMatch(/^\d+\. > exponential backoff from 2 s up to 10 minutes\n {3}Note: Cap it at 5 minutes:\n +ops asked for that\.$/m)
  expect(text).toMatch(/^\d+\. > The dead-letter table keeps failed jobs for 7 days\n {3}Note: Is that enough over a long weekend\? Make it 14\.$/m)
  expect(text).toMatch(/^\d+\. \(whole reply\)\n {3}Note: Also say what the tests cover\.$/m)
  expect(text).not.toContain('never added')
  // After the paste the person's own line is typed, then Enter: the agent gets both as one submitted message.
  // (The Enter goes in a write of its own once the agent has read the rest: wait for it.)
  const submits = () => standInLog(daemon, webhooks!.session, 'paste.log').filter((l) => 'submit' in l).map((l) => String(l.submit))
  await expect.poll(() => submits().at(-1), { timeout: 10_000 }).toBe(text + 'These are my notes on the reply above; please address each one.')
  expect(text).not.toContain('to be removed')
  // Control: the other agent got nothing.
  expect(pastes(review!.session)).toHaveLength(reviewBefore)
  // The overlay closes and the tab is shown (checked at the end, so the tests after this one still run).
  seen.closed = await overlay.waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false)
  await expect(page).toHaveURL(new RegExp(`/t/${webhooks!.terminal}$`))
  if (!seen.closed) await overlay.getByRole('button', { name: /^Close/ }).click()
  await expect(overlay).toBeHidden()
  await shot(page, '4-delivered')
  await untilStatus(owner, webhooks!.terminal, 'waiting')
  // That reply's notes are cleared: no count on the reply that was noted, if it is shown again.
  const again = await openReply(page, 'webhooks')
  await expect(notesButton(again.frame)).toHaveText(/^Notes$/)
  await expect(again.frame.locator('mark')).toHaveCount(0)
})

test('Send… from a passage notes it and opens the picker; another open tab gets the notes, the reply’s own tab nothing', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const { webhooks, review } = tabs as Record<string, { terminal: TerminalId; session: string }>
  const ownBefore = pastes(webhooks!.session).length
  const before = pastes(review!.session).length
  const { frame } = await openReply(page, 'webhooks')
  // The page is up before its reply is in it.
  await expect(frame.getByRole('article')).toHaveText(/\S/)
  const quote = (await frame.getByRole('article').innerText()).split(/\s+/).slice(0, 3).join(' ')
  await selectText(page, frame, quote)
  await frame.getByRole('group', { name: 'Selected passage' }).getByRole('button', { name: 'Send…' }).click()
  await frame.getByRole('textbox', { name: 'Your note' }).fill('Look at this in the review.')
  await frame.getByRole('textbox', { name: 'Your note' }).press('Enter')
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop).toContainText('Look at this in the review.')
  // The line typed after the notes is shown before Send, and is the same for another agent's tab.
  await expect(pop).toContainText('These are my notes on the reply above; please address each one.')
  // The reply's own tab comes chosen.
  await expect(pop.getByRole('radio', { name: /webhooks/ })).toBeChecked()
  await shot(page, '5-picker')
  await pop.getByRole('radio', { name: /^(?!New ).*review/ }).check()
  await pop.getByRole('button', { name: 'Send to review' }).click({ timeout: 5_000 })
  await expect.poll(() => pastes(review!.session).length, { timeout: 15_000 }).toBe(before + 1)
  const sent = pastes(review!.session).at(-1)!
  expect(sent).toMatch(/^1\. > .+\n {3}Note: Look at this in the review\.$/m)
  // Every note quotes a passage, so the header says so.
  expect(sent).toContain('\nEach note quotes the passage it is about.\n')
  const submits = () => standInLog(daemon, review!.session, 'paste.log').filter((l) => 'submit' in l).map((l) => String(l.submit))
  await expect.poll(() => submits().at(-1), { timeout: 10_000 }).toBe(sent + 'These are my notes on the reply above; please address each one.')
  expect(pastes(webhooks!.session)).toHaveLength(ownBefore)
  await untilStatus(owner, review!.terminal, 'waiting')
})

for (const { agent, row } of [
  { agent: 'qa', row: 'New QA stand-in tab' },
  { agent: 'claude', row: 'New Claude Code tab' },
  { agent: 'codex', row: 'New Codex tab' },
]) {
  test(`the picker's "${row}" opens that agent in a new tab and the notes arrive once it waits`, async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const { webhooks } = tabs as Record<string, { terminal: TerminalId; session: string }>
    await turn(owner, daemon, webhooks!.terminal, webhooks!.session, `reply notes for a new ${agent} tab`)
    const ownBefore = pastes(webhooks!.session).length
    const { overlay, frame } = await openReply(page, 'webhooks')
    await note(page, frame, `notes for a new ${agent} tab`, `to a new ${agent} tab`)
    const pop = await picker(page, overlay)
    await pop.getByRole('radio', { name: row }).check()
    if (agent === 'qa') {
      // A new tab's row offers the agent's models.
      await pop.getByRole('combobox').selectOption({ label: 'QA model B' })
    }
    const tabsBefore = await agentTabs()
    const sessionsBefore = standInSessions(daemon)
    await pop.getByRole('button', { name: /^Send to/ }).click({ timeout: 5_000 })
    const fresh = await newTabOf(agent, tabsBefore)
    await untilStatus(owner, fresh, 'waiting', 30_000)
    let session = ''
    await expect.poll(() => (session = standInSessions(daemon).find((s) => !sessionsBefore.includes(s)) ?? '')).not.toBe('')
    await expect.poll(() => pastes(session), { timeout: 20_000 }).toContainEqual(expect.stringContaining(`to a new ${agent} tab`))
    if (agent === 'qa') {
      const argv = standInLog(daemon, session, 'argv.json')
      expect(JSON.stringify(argv)).toContain('qa-model-b')
    }
    // Control: the reply's own tab got nothing.
    expect(pastes(webhooks!.session)).toHaveLength(ownBefore)
    await shot(page, `6-new-${agent}-tab`)
  })
}

test('a reply’s tab closes while its overlay is open with notes (the end checks what the overlay did)', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const before = standInSessions(daemon)
  const terminal = await openQa(owner, project, 'scratch')
  await untilStatus(owner, terminal, 'waiting')
  const session = standInSessions(daemon).find((s) => !before.includes(s))!
  tabs.scratch = { terminal, session }
  await turn(owner, daemon, terminal, session, 'answer')
  const { overlay, frame } = await openReply(page, 'scratch')
  await note(page, frame, 'exponential backoff', 'kept while the tab is gone')
  await expect(overlay.getByRole('button', { name: 'Send to scratch' })).toBeVisible()
  await owner.call('terminal.close', { terminal })
  // As the approved mock-up's "its tab closed" shows it (checked at the end, so the tests after this one still run).
  seen.keptWhenGone = await overlay
    .getByRole('button', { name: 'Send to…' })
    .waitFor({ timeout: 5_000 })
    .then(() => true, () => false)
  await shot(page, '7-tab-gone')
})

test('when the default tab is gone, the button reads "Send to…" and opens the picker with nothing chosen', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const temp = await openQa(owner, project, 'temporary')
  await untilStatus(owner, temp, 'waiting')
  const mail = await openMail(page, tabs.webhooks!.terminal)
  const set = await qaSend(owner, project, ['sendto', JSON.stringify({ terminal: temp })])
  expect(set.ok, JSON.stringify(set)).toBe(true)
  await expect(mail.getByRole('button', { name: 'Send to temporary' })).toBeVisible()
  await owner.call('terminal.close', { terminal: temp })
  await expect(mail.getByRole('button', { name: 'Send to…' })).toBeVisible()
  await shot(page, '7-default-gone')
  await mail.getByRole('button', { name: 'Send to…' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(pop.getByRole('button', { name: /^Send/ })).toBeDisabled()
  await pop.getByRole('button', { name: 'Cancel', exact: true }).click()
  await mail.getByRole('button', { name: /^Close/ }).click()
  await expect(mail).toBeHidden()
})

test('a plugin can send to a new tab by default: the made-up mail’s button opens a new QA tab with its text', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await qaSend(owner, project, ['text', 'Deploy window moved to Thursday: check the migration.'])
  let mail = await openMail(page, tabs.webhooks!.terminal)
  const main = mail.getByRole('button', { name: 'Send to a new QA stand-in tab' })
  await expect(main).toBeVisible()
  await shot(page, '8-mail-new-tab')
  const tabsBefore = await agentTabs()
  const sessionsBefore = standInSessions(daemon)
  await main.click()
  const fresh = await newTabOf('qa', tabsBefore)
  await untilStatus(owner, fresh, 'waiting', 30_000)
  let session = ''
  await expect.poll(() => (session = standInSessions(daemon).find((s) => !sessionsBefore.includes(s)) ?? '')).not.toBe('')
  await expect.poll(() => pastes(session), { timeout: 20_000 }).toContainEqual(expect.stringContaining('Deploy window moved to Thursday'))

  // The plugin changes its default to an open tab, then clears it: with no default there is no button (the control).
  mail = await openMail(page, tabs.review!.terminal)
  const set = await qaSend(owner, project, ['sendto', JSON.stringify({ terminal: tabs.review!.terminal })])
  expect(set.ok, JSON.stringify(set)).toBe(true)
  await expect(mail.getByRole('button', { name: 'Send to review' })).toBeVisible()
  await qaSend(owner, project, ['sendto', 'null'])
  await expect(mail.getByRole('button', { name: 'Choose where to send' })).toHaveCount(0)
  await mail.getByRole('button', { name: /^Close/ }).click()
})

test('notes are kept over a daemon restart, and the first press after it sends them', async ({ browser }) => {
  const { review } = tabs as Record<string, { terminal: TerminalId; session: string }>
  await turn(owner, daemon, review!.terminal, review!.session, 'reply a reply to keep notes on over a restart')
  let context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  let page = await context.newPage()
  await signInTrusted(context, page, daemon)
  let opened = await openReply(page, 'review')
  await note(page, opened.frame, 'keep notes on', 'kept over the restart')
  await expect(notesButton(opened.frame)).toHaveText(/Notes\s*1/)
  await context.close()

  await daemon.restart()
  owner = await daemon.trusted()
  for (const t of Object.values(tabs)) if (t !== tabs.scratch) await untilStatus(owner, t.terminal, 'waiting', 30_000)
  // A window signed in after the restart (the daemon wrote a fresh local token).
  context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  page = await context.newPage()
  try {
    await signInTrusted(context, page, daemon)
    opened = await openReply(page, 'review')
    await expect(notesButton(opened.frame)).toHaveText(/Notes\s*1/)
    await expect(opened.frame.locator('mark').filter({ hasText: 'keep notes on' })).toBeVisible()
    await shot(page, '9-after-restart')
    const before = pastes(review!.session).length
    await opened.overlay.getByRole('button', { name: 'Send to review' }).click()
    await expect.poll(() => pastes(review!.session).length, { timeout: 15_000 }).toBe(before + 1)
    expect(pastes(review!.session).at(-1)).toContain('kept over the restart')
  } finally {
    await context.close()
  }
})

// What the delivered send to the same tab and the closed tab showed, against the approved mock-up and its build plan:
// one test, each point checked on its own, after the rest have run.
test('as the approved mock-up shows: the notes name the reply’s tab, a delivered send closes the overlay, a closed tab keeps it', () => {
  expect(seen.about, 'the send to the same tab ran').toBeDefined()
  expect(seen.keptWhenGone, 'the tab-closed test ran').toBeDefined()
  expect.soft(seen.about, 'the sent text names the agent and the tab').toMatch(/^About: QA stand-in.s latest reply in the tab .webhooks.$/)
  expect.soft(seen.closed, 'once the notes are delivered, the overlay closes and the tab is shown').toBe(true)
  expect.soft(seen.keptWhenGone, 'when the reply’s tab closes, its overlay stays, its button reading “Send to…”').toBe(true)
})
