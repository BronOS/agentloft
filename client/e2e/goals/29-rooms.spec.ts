// Goal 29: rooms. A plugin makes a room and its agents talk in it with `aloft room`; the person sees it open beside
// their terminal without losing the keyboard, reads the messages and documents as plain text, and holds the brakes:
// pause, resume, remove, end, delete, and a limit on deliveries nobody watched. It moves like a page. A guest sees
// nothing of it.

import AxeBuilder from '@axe-core/playwright'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, RoomInfo, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Locator, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { joinAsGuest } from '../pages.ts'
import { installAgentPlugins, typeLine, untilStatus } from './agent-helpers.ts'
import { expect, fileText, sync, test } from './helpers.ts'
import { catTo, freshProject, menu, open, overlay, panelButton, rightPanel, topTab, closeIn, inStrip, shownIn } from './layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, probe, showProject, signInTrusted } from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let lead: TerminalId
let tester: TerminalId
let id: number

/** One `ctx.rooms` call of QA's plugin. */
async function rooms(method: string, ...args: unknown[]) {
  const r = (await probe(owner, project, [method, JSON.stringify(args)], { name: 'qa-rooms' })) as unknown as { ok: boolean; value: never; error?: unknown }
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return r.value as unknown
}

/** `aloft room …`, run by the agent in `terminal` in its own tab. */
async function say(terminal: TerminalId, args: string) {
  await untilStatus(owner, terminal, 'waiting')
  await typeLine(owner, terminal, `run aloft room ${args}`)
  await untilStatus(owner, terminal, 'waiting')
}

/** Opens one more agent into the room, naming no place. */
const member = async (name: string) => (await rooms('open', id, { agent: 'qa', name })) as TerminalId

const info = async (): Promise<RoomInfo | undefined> => (await sync(owner)).rooms.find((r) => r.id === id)
const room = (page: Page): Locator => page.getByRole('region', { name: 'Room Retries' })
const SHOTS = process.env.ROOM_SHOTS
const shot = async (page: Page, name: string) => void (SHOTS && (await page.screenshot({ path: `${SHOTS}/${name}.png` })))
const row = (page: Page, name: string): Locator => room(page).getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: name })
const log = (page: Page): Locator => room(page).getByRole('tabpanel')

test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
  await installAgentPlugins(daemon, [project])
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.rooms'), [project])
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await open(owner, project, 'keys', { launch: catTo(`${daemon.home}/keys`) })
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
  await topTab(page, 'keys').click()
  await page.getByRole('main').locator('.xterm').first().click()
  await page.keyboard.type('one')
  // Tabs of their own here: what follows names each one. How members open together has its own test.
  await owner.call('settings.set', { key: 'roomMemberPlace', value: 'tab' })
  id = (await rooms('create', 'Retries')) as number
  lead = (await rooms('open', id, { agent: 'qa', name: 'lead', coordinator: true })) as TerminalId
  tester = (await rooms('open', id, { agent: 'qa', name: 'tester' })) as TerminalId
  await untilStatus(owner, lead, 'waiting')
  await untilStatus(owner, tester, 'waiting')
})
test.afterEach(async () => {
  if ((await info())?.ended === false) await owner.call('room.end', { room: id })
  if (await info()) await owner.call('room.delete', { room: id })
  for (const t of (await sync(owner)).tabs) await owner.call('terminal.close', { terminal: t.terminal })
  await owner.call('settings.set', { key: 'roomPauseAfter', value: 100 })
})

test('it opens beside the terminal, the typing stays there, and what the agents say is plain text', async ({ page }) => {
  await expect(shownIn(page, 'right')).toHaveAccessibleName('Retries')
  await page.keyboard.type('two')
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toContain('onetwo')
  await expect(row(page, 'lead')).toContainText('coordinator')
  await say(lead, `send tester '<b id=evil>look</b> at retry.rs'`)
  await expect(log(page).getByText('<b id=evil>look</b> at retry.rs')).toBeVisible()
  await expect(page.locator('#evil')).toHaveCount(0)
  // Told by one line, not read yet; the tab carries the count, and the row has the way to say it again.
  await expect(row(page, 'tester')).toContainText('1 unread: told, not read yet')
  await expect(topTab(page, 'tester').or(page.getByRole('tab').filter({ has: page.getByRole('img', { name: 'in the room Retries, 1 unread' }) })).first()).toBeVisible()
  await expect(row(page, 'tester').getByRole('button', { name: 'Deliver now' })).toBeVisible()
  await shot(page, 'told')
  await say(tester, 'read')
  await expect(row(page, 'tester')).not.toContainText('unread')
  // Documents, read in place.
  await say(lead, `doc put shared/plan.md 'step one'`)
  await room(page).getByRole('tab', { name: 'Documents' }).click()
  await room(page).getByRole('button', { name: 'plan.md' }).click()
  await expect(room(page).getByText('step one')).toBeVisible()
  await say(lead, `doc put shared/plan.md 'step two'`)
  await expect(room(page).getByText('step two')).toBeVisible()
  await shot(page, 'doc')
  await room(page).getByRole('button', { name: 'All documents' }).click()
  // The tabs answer the arrow keys.
  await room(page).getByRole('tab', { name: 'Documents' }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect(room(page).getByRole('tab', { name: 'Messages' })).toBeFocused()
  await expect(log(page).getByText('look')).toBeVisible()
  const found = await new AxeBuilder({ page }).include('.room').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
})

test('the person pauses, resumes, removes, ends and deletes', async ({ page }) => {
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(room(page).getByText('You paused this room')).toBeVisible()
  await say(lead, 'send tester again')
  await expect(row(page, 'tester')).toContainText('1 unread')
  await expect(row(page, 'tester')).not.toContainText('told')
  await room(page).getByRole('button', { name: 'Resume' }).click()
  await expect(row(page, 'tester')).toContainText('told, not read yet')
  // Automatic delivery off for one member.
  await say(tester, 'read')
  await row(page, 'tester').getByRole('button', { name: 'tester: more' }).click()
  await menu(page).getByRole('menuitemcheckbox', { name: 'Deliver automatically' }).click()
  await expect(row(page, 'tester')).toContainText('automatic delivery is off')
  await say(lead, 'send tester third')
  await expect(row(page, 'tester')).toContainText('you turned automatic delivery off')
  await row(page, 'tester').getByRole('button', { name: 'Deliver now' }).click()
  await expect(row(page, 'tester')).toContainText('told, not read yet')
  await row(page, 'tester').getByRole('button', { name: 'tester: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'Remove from the room…' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  await expect(row(page, 'tester')).toHaveCount(0)
  expect((await sync(owner)).tabs.some((t) => t.terminal === tester)).toBe(true)
  await page.getByRole('button', { name: 'Retries: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'End this room…' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'End the room' }).click()
  await expect(room(page).getByText('This room has ended')).toBeVisible()
  // Its pane closed, the project's menu still leads to it.
  await shownIn(page, 'right').focus()
  await page.keyboard.press('Delete')
  await expect(room(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Project: harbor' }).click()
  await page.getByRole('menuitem', { name: 'Rooms' }).click()
  await page.getByRole('menuitem', { name: 'Retries' }).click()
  await expect(log(page).getByText('third')).toBeVisible()
  await page.getByRole('button', { name: 'Retries: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'Delete this room…' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(room(page)).toHaveCount(0)
  expect(await info()).toBeUndefined()
})

test('it pauses by itself at the limit, says why, and leads to the setting', async ({ page }) => {
  await owner.call('settings.set', { key: 'roomPauseAfter', value: 1 })
  await say(lead, 'send tester first')
  await expect(room(page).getByText('Paused after 1 delivery without you')).toBeVisible()
  await shot(page, 'limit')
  await room(page).getByRole('button', { name: 'Change the limit' }).click()
  const n = page.getByLabel('Deliveries before it pauses')
  await expect(n).toHaveValue('1')
  await n.fill('40')
  await n.press('Enter')
  await expect.poll(async () => (await sync(owner)).settings?.roomPauseAfter).toBe(40)
  await page.getByRole('switch', { name: 'Pause a room that runs without you' }).click()
  await expect(page.getByText('Rooms no longer stop by themselves')).toBeVisible()
  await shot(page, 'settings')
})

test('it moves to a tab and an overlay, closes without ending, and opens again from a member’s tab', async ({ page }) => {
  await say(lead, 'send tester hello')
  await shot(page, 'hello')
  await page.getByRole('button', { name: 'Retries: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'Move to a tab' }).click()
  await expect(page.getByRole('tab', { name: 'Retries', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('main').getByText('hello')).toBeVisible()
  await shot(page, 'tab')
  const [card, pane] = [await page.getByRole('main').boundingBox(), await room(page).boundingBox()]
  expect(pane!.width).toBeGreaterThan(card!.width - 4)
  // The members stay a list however wide the room is: one a line.
  const [first, second] = [await row(page, 'lead').boundingBox(), await row(page, 'tester').boundingBox()]
  expect(second!.x).toBe(first!.x)
  expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height)
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`))
  await page.getByRole('button', { name: 'Retries: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'Move to an overlay' }).click()
  await expect(overlay(page, 'Retries').getByText('hello')).toBeVisible()
  await page.waitForTimeout(SHOTS ? 500 : 0)
  await shot(page, 'overlay')
  await expect(log(page)).toBeFocused()
  // Its ✕ asks over the overlay; Esc leaves the question, and then hides the room without one.
  const asks = page.getByRole('dialog', { name: 'Close the room “Retries”?' })
  await overlay(page, 'Retries').getByRole('button', { name: 'Close Retries' }).click()
  await expect(asks.getByRole('button', { name: 'Hide' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(asks).toBeHidden()
  await expect(room(page)).toBeVisible()
  await log(page).focus()
  await page.keyboard.press('Escape')
  await expect(room(page)).toHaveCount(0)
  expect((await info())?.ended).toBe(false)
  await page.getByRole('img', { name: /in the room Retries/ }).first().click()
  await expect(rightPanel(page).getByText('hello')).toBeVisible()
  // A reload draws it again where it was.
  await page.reload()
  await expect(rightPanel(page).getByText('hello')).toBeVisible()
})

test('a restart pauses it and keeps what was unread; a guest sees nothing of it', async ({ browser }) => {
  await say(lead, 'send tester kept')
  const invite = await owner.call('access.invite', { project, name: 'Ann', scope: 'all', tabs: [], expires: 'hour' })
  const guest = await browser.newContext()
  const g = await joinAsGuest(guest, invite.link)
  await expect(g.getByRole('tab').first()).toBeVisible()
  await expect(g.getByText('Retries')).toHaveCount(0)
  await expect(g.getByRole('img', { name: /in the room/ })).toHaveCount(0)
  await guest.close()
  await daemon.restart()
  owner = await daemon.trusted()
  // The daemon writes a new local token at each start: a new window signs in with it.
  const again = await browser.newContext()
  const page = await again.newPage()
  await signInTrusted(again, page, daemon)
  await showProject(page, daemon, project)
  await shot(page, 'restart')
  await expect(room(page).getByText('Paused because agentloft restarted')).toBeVisible({ timeout: 20_000 })
  await expect(row(page, 'tester')).toContainText('1 unread')
  await expect(log(page).getByText('kept')).toBeVisible()
  await again.close()
})

test('new members open in the group, the split or the tab the person chose, and take no keyboard', async ({ page }) => {
  const layout = async () => (await sync(owner)).layouts.find((l) => l.project === project)!.layout.main
  await page.keyboard.type('two')
  await page.goto(`${daemon.url}/settings/rooms`)
  await page.getByText('A tab group', { exact: true }).click()
  await expect.poll(async () => (await sync(owner)).settings?.roomMemberPlace).toBe('group')
  await shot(page, 'settings')
  await showProject(page, daemon, project)
  await topTab(page, 'keys').click()
  await page.getByRole('main').locator('.xterm').first().click()
  // The room's title names the group made for it, and the person stays where they were.
  const one = await member('one')
  await expect.poll(async () => (await layout()).find((t) => t.kind === 'group')).toMatchObject({
    name: 'Retries', members: [{ kind: 'pane', terminal: lead }, { kind: 'pane', terminal: one }],
  })
  const two = await member('two')
  await expect.poll(async () => (await layout()).find((t) => t.kind === 'group')).toMatchObject({ members: [{ terminal: lead }, { terminal: one }, { terminal: two }] })
  await page.keyboard.type('three')
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toContain('three')
  const grouped = page.getByRole('tab', { description: /^Tab group/ })
  await expect(grouped.getByRole('img', { name: 'in the room Retries', exact: true })).toBeVisible()
  await say(tester, 'send one hi')
  await say(tester, 'send two hi')
  await expect(grouped.getByRole('img', { name: 'in the room Retries, 2 unread' })).toBeVisible()
  await grouped.locator('.lbl').click()
  await shot(page, 'group')
  for (const t of [one, two]) await owner.call('terminal.close', { terminal: t })
  // Split: the first on the lead's right, the next below it.
  await owner.call('settings.set', { key: 'roomMemberPlace', value: 'split' })
  const right = await member('right')
  const below = await member('below')
  await expect.poll(async () => (await layout()).find((t) => t.kind === 'split')).toMatchObject({
    axis: 'row',
    children: [{ kind: 'pane', terminal: lead }, { kind: 'split', axis: 'column', children: [{ terminal: right }, { terminal: below }] }],
  })
  await shot(page, 'split')
})

test('a click on a member goes to its tab: in a group, by the keyboard, and from an overlay', async ({ page, browserName }) => {
  // The tab with the keys: the terminal that typing goes to.
  const selected = (terminal: TerminalId) => expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-terminal]')?.getAttribute('data-terminal'))).toBe(String(terminal))
  // Anywhere on the row, not only on the name; its own buttons do their own thing.
  const box = (await row(page, 'tester').boundingBox())!
  expect((await row(page, 'tester').getByText('tester').boundingBox())!.x - box.x, 'the name is on the left').toBeLessThan(70)
  await page.mouse.click(box.x + 6, box.y + box.height / 2)
  await selected(tester)
  await row(page, 'lead').getByRole('button', { name: 'lead: more' }).click()
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(topTab(page, 'tester')).toHaveAttribute('aria-selected', 'true')
  // Safari's Tab passes buttons by, Option+Tab does not.
  const alt = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+' : ''
  const name = row(page, 'lead').getByRole('button', { name: /^lead/ }).first()
  await name.focus()
  await page.keyboard.press(`${alt}Shift+Tab`)
  await expect(name).not.toBeFocused()
  await page.keyboard.press(`${alt}Tab`)
  await expect(name).toBeFocused()
  await shot(page, 'row')
  await page.keyboard.press('Enter')
  await selected(lead)
  // A member of a group that shows another one.
  await owner.call('settings.set', { key: 'roomMemberPlace', value: 'group' })
  const one = await member('one')
  await row(page, 'one').click()
  await selected(one)
  await page.getByRole('button', { name: 'Retries: more' }).click()
  await menu(page).getByRole('menuitem', { name: 'Move to an overlay' }).click()
  await expect(overlay(page, 'Retries')).toBeVisible()
  await row(page, 'tester').click()
  await expect(overlay(page, 'Retries')).toBeHidden()
  await selected(tester)
})

/** The members whose row is marked as on show, by a window's own word and to a screen reader. */
const onShow = (page: Page): Locator => room(page).getByRole('list', { name: 'Members' }).locator('[aria-current="true"]')

test('the member whose tab the window shows is marked: by a click, a key and a tab that closes, in a split, and per window', async ({ page, context }) => {
  // The person's own tab is on show: nobody's row.
  await expect(row(page, 'lead')).toBeVisible()
  await expect(onShow(page)).toHaveCount(0)
  await topTab(page, 'tester').click()
  await expect(onShow(page)).toHaveText(/^tester/)
  // More than its colour: a line at its start, and its name in bold.
  const look = (name: string) =>
    row(page, name).evaluate((el) => {
      const line = getComputedStyle(el, '::before')
      return [line.content !== 'none' && line.borderLeftWidth, getComputedStyle(el.querySelector('.al-row-title')!).fontWeight]
    })
  expect(await look('tester')).toEqual(['3px', '700'])
  expect(await look('lead')).toEqual([false, '500'])
  const found = await new AxeBuilder({ page }).include('.room').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(found.violations.map((v) => v.id)).toEqual([])
  // The keys in the panel leave it as it is.
  await log(page).focus()
  await expect(onShow(page)).toHaveText(/^tester/)
  // By a key of the tab row.
  await topTab(page, 'tester').focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect(topTab(page, 'lead')).toHaveAttribute('aria-selected', 'true')
  await expect(onShow(page)).toHaveText(/^lead/)
  // Another window, on another tab.
  const other = await context.newPage()
  await showProject(other, daemon, project)
  await topTab(other, 'tester').click()
  await expect(onShow(other)).toHaveText(/^tester/)
  await expect(onShow(page)).toHaveText(/^lead/)
  await other.close()
  // A split of two members: the one with the keys, and the last one while they are in the panel.
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: tester }, to: { kind: 'beside', pane: lead, side: 'right' } })
  const at = (t: TerminalId) => page.getByRole('main').locator(`[data-terminal="${t}"] .xterm`)
  await expect(at(tester)).toBeVisible()
  await expect(onShow(page)).toHaveText(/^lead/)
  await at(tester).click()
  await expect(onShow(page)).toHaveText(/^tester/)
  await log(page).focus()
  await expect(onShow(page)).toHaveText(/^tester/)
  await at(lead).click()
  await expect(onShow(page)).toHaveText(/^lead/)
  // Its tab closes: the one left is on show, and then the person's own.
  await owner.call('terminal.close', { terminal: lead })
  await expect(onShow(page)).toHaveText(/^tester/)
  await topTab(page, 'keys').click()
  await expect(onShow(page)).toHaveCount(0)
})

test('the mark beside a member that needs the person and one that works', async ({ page }) => {
  const third = await member('writer')
  await untilStatus(owner, third, 'waiting')
  await owner.call('settings.set', { key: 'roomMemberPlace', value: 'tab' })
  await topTab(page, 'writer').click()
  await expect(onShow(page)).toHaveText(/^writer/)
  await typeLine(owner, lead, 'ask')
  await untilStatus(owner, lead, 'needsYou')
  await typeLine(owner, tester, 'sleep 20000')
  await untilStatus(owner, tester, 'busy')
  // Neither state is a mark of the tab on show, whatever it is.
  await expect(onShow(page)).toHaveCount(1)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await shot(page, `on-show-${scheme}`)
    if (SHOTS) await room(page).screenshot({ path: `${SHOTS}/on-show-${scheme}-room.png` })
  }
})

test('a hidden room goes on, says where it went, and is one click away in the empty panel', async ({ page }) => {
  const panel = rightPanel(page)
  await closeIn(page, 'right', 'Retries')
  const asks = page.getByRole('dialog', { name: 'Close the room “Retries”?' })
  await expect(asks.getByText('its 2 agents can’t send messages here any more')).toBeVisible()
  await shot(page, 'close')
  await asks.getByRole('button', { name: 'Cancel' }).click()
  await expect(asks).toHaveCount(0)
  await expect(room(page)).toBeVisible()
  await closeIn(page, 'right', 'Retries')
  await expect(asks.getByRole('button', { name: 'Hide' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(room(page)).toHaveCount(0)
  await expect(page.getByText('“Retries” is hidden, its agents go on.')).toBeVisible()
  expect((await info())?.ended).toBe(false)
  await say(lead, 'send tester still here')
  // Nothing is left there, so the panel is gone too; its button opens it, empty, with the way back.
  await expect(panel).toBeHidden()
  await panelButton(page, 'Right panel').click()
  const hidden = panel.getByRole('region', { name: 'Hidden rooms' }).getByRole('button', { name: /Retries/ })
  await expect(hidden).toContainText('2 agents, 1 unread')
  await shot(page, 'hidden')
  const found = await new AxeBuilder({ page }).include('.pempty').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(found.violations.map((v) => v.id)).toEqual([])
  await hidden.click()
  await expect(room(page).getByText('still here')).toBeVisible()
  // Shown by the person's click, the room takes the keys, a moment after it is drawn.
  await expect(room(page).getByRole('tabpanel')).toBeFocused()
  // Ended from the same question: its pane goes, and the project's menu still leads to it.
  await shownIn(page, 'right').focus()
  await page.keyboard.press('Delete')
  await asks.getByRole('button', { name: 'End the room' }).click()
  await expect(page.getByText('“Retries” ended.')).toBeVisible()
  await expect(room(page)).toHaveCount(0)
  expect((await info())?.ended).toBe(true)
  await panelButton(page, 'Right panel').click()
  await expect(panel.getByText('The right panel is empty')).toBeVisible()
  await expect(panel.getByRole('region', { name: 'Hidden rooms' })).toHaveCount(0)
})

test('a room hidden with its panel says on its icon what waits there, and takes nothing over', async ({ page }) => {
  await panelButton(page, 'Right panel').click()
  await expect(room(page)).toBeHidden()
  const icon = inStrip(page, 'right', /^Retries/)
  await expect(icon).toHaveAccessibleName('Retries')
  await page.getByRole('main').locator('.xterm').first().click()
  await page.keyboard.type('three')
  await say(lead, 'send tester while you were out')
  await expect(icon).toHaveAccessibleName('Retries, 1 unread')
  await expect(icon).toHaveText('1')
  await expect(icon).toHaveAttribute('aria-pressed', 'false')
  await expect(room(page)).toBeHidden()
  await page.keyboard.type('four')
  await expect.poll(() => fileText(`${daemon.home}/keys`)).toContain('threefour')
  await icon.click()
  await expect(log(page).getByText('while you were out')).toBeVisible()
  await say(tester, 'read')
  await expect(icon).toHaveAccessibleName('Retries')
})

test('ending a room closes the tabs opened for it when asked to, and remembers the choice', async ({ page }) => {
  const alive = async () => (await sync(owner)).tabs.filter((t) => t.project === project && t.state.kind === 'running').map((t) => t.terminal)
  const asks = page.getByRole('dialog', { name: /Retries/ })
  const box = asks.getByRole('checkbox', { name: /also close the 2 tabs opened for it: lead, tester/ })
  const close = () => closeIn(page, 'right', 'Retries')
  await close()
  await expect(box).not.toBeChecked()
  // Ticked and cancelled is no choice.
  await box.check()
  await asks.getByRole('button', { name: 'Cancel' }).click()
  await expect(asks).toHaveCount(0)
  await close()
  await expect(box).not.toBeChecked()
  await box.check()
  await shot(page, 'close-tabs')
  await asks.getByRole('button', { name: 'End the room' }).click()
  await expect.poll(alive).not.toContain(lead)
  await expect.poll(alive).not.toContain(tester)
  expect(await alive(), 'the person’s own tab stays').toHaveLength(1)
  await owner.call('room.delete', { room: id })
  // The next room, after a reload, from the room's own menu: still ticked. Unticked, the tab stays, and that is kept.
  id = (await rooms('create', 'Retries')) as number
  const one = await member('one')
  await page.reload()
  const more = async () => {
    await page.getByRole('button', { name: 'Retries: more' }).click()
    await menu(page).getByRole('menuitem', { name: 'End this room…' }).click()
  }
  await more()
  const single = asks.getByRole('checkbox', { name: /also close the tab opened for it: one/ })
  await expect(single).toBeChecked()
  await expect(asks.getByRole('button', { name: 'Hide' })).toHaveCount(0)
  await single.uncheck()
  await asks.getByRole('button', { name: 'End the room' }).click()
  await expect(room(page).getByText('This room has ended')).toBeVisible()
  expect(await alive()).toContain(one)
  expect(await page.evaluate(() => localStorage.getItem('agentloft.endRoomCloses'))).toBe('no')
})
