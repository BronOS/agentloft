// Goal 4: invite a guest with each scope (D-2) in a second window of the same browser (D-1): the guest at /guest,
// the owner at /. The guest sees only its scope, cannot type (D-3), and sees no other project, settings or path.
// Removing the guest ends its window at once. Each negative check has its positive control beside it.

import { realpathSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from '../fixture.ts'
import { joinAsGuest, signIn } from '../pages.ts'
import { expect, screen, sync, test, typeLine } from './helpers.ts'

let daemon: Daemon
let seeded: Seeded
let folder: string
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(3)
  folder = (await sync(await daemon.owner())).projects.find((p) => p.id === seeded.project)!.folder!
})
test.afterAll(() => daemon?.stop())

/** Everything a page shows or holds outside the terminal's own drawing (the shared screen may show anything). */
const pageText = (p: Page) =>
  p.evaluate(() => {
    const copy = document.documentElement.cloneNode(true) as HTMLElement
    copy.querySelectorAll('.xterm').forEach((x) => x.remove())
    return `${document.title}\n${copy.outerHTML}\n${JSON.stringify({ ...localStorage })}`
  })

/** Invites from the Share dialog, as a person does; returns the link. */
async function inviteFromShare(page: Page, name: string, only?: string[]) {
  await page.getByRole('button', { name: /^Share/ }).first().click()
  const dialog = page.getByRole('dialog', { name: /^Share / })
  await dialog.getByLabel('For').fill(name)
  if (only) {
    await dialog.getByText('Only these tabs').click()
    for (const t of only) await dialog.getByRole('checkbox', { name: t }).check()
  }
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const link = await dialog.getByLabel('Invite link').inputValue()
  await dialog.getByRole('button', { name: 'Done' }).click()
  return link
}

for (const scope of ['all', 'only'] as const) {
  test(`a guest with "${scope === 'all' ? 'All tabs, and new ones' : 'Only these tabs'}": sees its scope, cannot type, sees nothing else; removed, its window ends at once`, async ({ context, page }) => {
    const name = scope === 'all' ? 'Dana' : 'Sam'
    await signIn(page, daemon)
    await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
    await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
    // Positive control for the path check: the owner's page does show the folder.
    expect(await pageText(page)).toContain(folder)

    const link = await inviteFromShare(page, name, scope === 'only' ? ['t1', 't2'] : undefined)
    expect(new URL(link).pathname).toBe('/join')
    const guest = await joinAsGuest(context, link)
    await expect(page).toHaveURL(new RegExp(`^${daemon.url}/p/`))
    await expect(guest).toHaveURL(/\/guest(\/t\/\d+)?$/)

    // Its scope: the shared tabs, and for "all" a tab opened later too; for "only", not t3 and not the later one.
    const guestTabs = guest.getByRole('tablist', { name: 'Tabs' }).locator('.tab .lbl')
    await expect.poll(() => guestTabs.allTextContents()).toEqual(scope === 'all' ? ['t1', 't2', 't3'] : ['t1', 't2'])
    const later = await (await daemon.owner()).call('terminal.open', {
      project: seeded.project,
      launch: { kind: 'shell' },
      title: `later-${scope}`,
      cols: 100,
      rows: 30,
    })
    await expect.poll(() => guestTabs.allTextContents()).toEqual(scope === 'all' ? ['t1', 't2', 't3', 'later-all'] : ['t1', 't2'])
    await (await daemon.owner()).call('terminal.close', { terminal: later.terminal })

    // It sees the shared tab live (positive control) …
    await guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't1', exact: true }).click()
    await expect(guest.getByRole('main', { name: 't1' })).toBeVisible()
    await typeLine(page, `echo owner-typed-${scope}-$((6*7))`)
    await expect(screen(guest)).toContainText(`owner-typed-${scope}-42`)
    // … and the owner sees it watching.
    await expect(page.getByText(`${name} is watching`)).toBeVisible()

    // … but cannot type: a notice says so, and nothing reaches the shell.
    await typeLine(guest, `echo guest-typed-${scope}-$((6*7))`)
    await expect(guest.getByText('Read only', { exact: true })).toBeVisible()
    await typeLine(page, `echo owner-again-${scope}`)
    await expect(screen(page)).toContainText(`owner-again-${scope}`)
    await expect(screen(page)).not.toContainText(`guest-typed-${scope}-42`)
    await expect(screen(page)).not.toContainText(`guest-typed-${scope}`)

    // Nothing else: no other project, no path, no settings, no + menu, no owner key.
    const seen = await pageText(guest)
    for (const secret of ['tidepool', folder, realpathSync(daemon.home), daemon.home]) {
      expect(seen.includes(secret), `the guest's page shows ${secret}`).toBe(false)
    }
    // The project dropdown is only a name: it opens nothing (no other project, no Settings).
    await expect(guest.getByRole('button', { name: /^Project:/ })).toBeDisabled()
    await expect(guest.getByRole('menuitem', { name: 'Settings' })).toHaveCount(0)
    await expect(guest.getByRole('button', { name: 'New tab' })).toHaveCount(0)
    await expect(guest.getByRole('button', { name: /^Share/ })).toHaveCount(0)
    // Positive control: the owner's dropdown opens, with Settings in it.
    await page.getByRole('button', { name: /^Project:/ }).click()
    await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
    await page.keyboard.press('Escape')

    // Removed from the owner's settings: the guest's window ends at once and forgets its key; the owner's stays.
    await page.goto(`${daemon.url}/settings/access`)
    await page.locator('.dev-row').filter({ hasText: name }).getByRole('button', { name: 'Remove' }).click()
    await expect(guest.getByText('Your access has ended')).toBeVisible({ timeout: 2_000 })
    expect(await guest.evaluate(() => localStorage.getItem('agentloft.guest'))).toBeNull()
    expect(await guest.evaluate(() => localStorage.getItem('agentloft.owner'))).not.toBeNull()
    await expect(page.getByText(`${name} removed`)).toBeVisible()
    await expect(page.getByText(name, { exact: true })).toHaveCount(0)
    // A reload does not bring it back.
    await guest.reload()
    await expect(guest.getByText('Your access has ended')).toBeVisible()
    await guest.close()
  })
}

test('a guest never learns a command’s argv: not from the tab row, its tooltips, the bar or the window title', async ({ context, page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  // A command with something in its arguments, started from "Command…" as a person does.
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Command/ }).click()
  await page.keyboard.type(`sh -c 'echo started; sleep 600' x --api-key=qa-argv-secret-7`)
  await page.getByRole('button', { name: 'Start' }).click()
  await expect(screen(page)).toContainText('started')
  // Positive control: the owner does see the argv.
  expect(await pageText(page)).toContain('qa-argv-secret-7')

  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Ari' }))
  const list = guest.getByRole('tablist', { name: 'Tabs' })
  await expect.poll(async () => (await list.locator('.tab .lbl').allTextContents()).length).toBeGreaterThanOrEqual(4)
  await list.getByRole('tab').last().click()
  await expect(screen(guest)).toContainText('started')
  const where = {
    'window title': await guest.title(),
    'tab list': (await list.textContent()) ?? '',
    header: (await guest.locator('header.bar').textContent()) ?? '',
    'the card’s head': (await guest.locator('.tabline').textContent()) ?? '',
    'tab tooltip': (await list.getByRole('tab').last().getAttribute('title')) ?? '',
  }
  for (const [place, text] of Object.entries(where)) {
    expect(text.includes('qa-argv-secret-7'), `the guest's ${place} shows the argv: ${text}`).toBe(false)
  }
  expect((await pageText(guest)).includes('qa-argv-secret-7'), 'the argv is nowhere in the guest page').toBe(false)
})

test('a guest’s tab does not call a command tab a shell', async ({ context }) => {
  const client = await daemon.owner()
  const opened = await client.call('terminal.open', {
    project: seeded.project,
    launch: { kind: 'command', argv: ['sh', '-c', 'echo kind-check; sleep 600'] },
    title: 'kind-check',
    cols: 100,
    rows: 30,
  })
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Kim' }))
  await guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 'kind-check', exact: true }).click()
  await expect(screen(guest)).toContainText('kind-check')
  const tab = (name: string) => guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name, exact: true })
  await expect(tab('kind-check')).toHaveAttribute('title', /· command\b/)
  // Positive control: a shell tab's tooltip does say shell.
  await guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 't1', exact: true }).click()
  await expect(tab('t1')).toHaveAttribute('title', /· shell\b/)
  await client.call('terminal.close', { terminal: opened.terminal })
})
