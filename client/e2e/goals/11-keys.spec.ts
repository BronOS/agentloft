// Goal 11: keys. A keyboard scheme is chosen per kind of device in Settings › Keyboard and takes effect in an open
// window at once: under "Ctrl" the app takes Ctrl+J (the bottom panel), under "Ctrl+Shift" Ctrl+J reaches the
// program and the app's key is Ctrl+Shift+J. Shortcuts follow the key's place, so they work under a Russian layout.

import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, test } from './helpers.ts'
import {
  addEntries,
  ctrlKeysEverywhere,
  freshProject,
  overlay,
  panelButton,
  panes,
  pressAs,
  textOf,
  topOf,
  untilLayout,
} from './layout-helpers.ts'

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  await addEntries(owner, {
    id: 'qa-dock',
    label: 'dock',
    launch: { kind: 'shell' },
    scope: 'all',
    place: 'right',
    shortcut: { code: 'KeyL', ctrl: false, alt: true, shift: true, meta: false },
  })
})
test.afterAll(() => daemon?.stop())

const pressed = (page: Page) => panelButton(page, 'Bottom panel').getAttribute('aria-pressed')
const flipped = (was: string | null) => (was === 'true' ? 'false' : 'true')

test('a scheme switch takes effect in the open window: Ctrl+J is the app’s under Ctrl, the shell’s under Ctrl+Shift', async ({
  context,
  page,
}) => {
  await ctrlKeysEverywhere(owner)
  const p = await freshProject(daemon, owner, 'schemes', 1)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${p.tabs[0]}`)
  const term = textOf(page.getByRole('tabpanel'))
  await page.getByRole('tabpanel').locator('.xterm').click()

  // Under Ctrl: Ctrl+J shows or hides the bottom panel, and the shell gets nothing (the line is still being typed).
  let was = await pressed(page)
  await page.keyboard.type('echo ctrl-$((6*7))')
  await page.keyboard.press('Control+KeyJ')
  await expect(panelButton(page, 'Bottom panel')).toHaveAttribute('aria-pressed', flipped(was))
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.type('-same-line')
  await page.keyboard.press('Enter')
  await expect(term).toContainText('ctrl-42-same-line')

  // Settings › Keyboard in another page of this browser: Ctrl+Shift for this kind of device (its one scheme row),
  // and for the other kind through the sdk.
  const settings = await context.newPage()
  await settings.goto(`${daemon.url}/settings/keyboard`)
  const select = settings.getByRole('combobox', { name: 'Scheme on this computer' })
  const value = await select.locator('option', { hasText: /^Ctrl\+Shift/ }).getAttribute('value')
  await select.selectOption(value!)
  // The row is this computer's kind and nothing else: one of the two schemes turns Ctrl+Shift, the other stays Ctrl.
  // Which one is the app's to tell: Playwright's desktop Chrome says Windows in its user agent on every system, while
  // navigator.platform says the real one, so the spec does not guess.
  await expect
    .poll(async () => {
      const { mac, other } = (await owner.call('state.sync', {})).settings!.keyPreset
      return [mac, other].toSorted()
    })
    .toEqual(['ctrl', 'ctrlShift'])
  await owner.call('settings.set', { key: 'keyPreset', value: { mac: 'ctrlShift', other: 'ctrlShift' } })
  await settings.close()

  // The open window, not reloaded: Ctrl+J is a line feed for the shell, which runs the line; the panel stays.
  await page.bringToFront()
  await page.getByRole('tabpanel').locator('.xterm').click()
  was = await pressed(page)
  await page.keyboard.type('echo shell-$((6*7))')
  await page.keyboard.press('Control+KeyJ')
  await expect(term).toContainText('shell-42')
  expect(await pressed(page)).toBe(was)
  // Ctrl+Shift+J is the panel's key now.
  await page.keyboard.press('Control+Shift+KeyJ')
  await expect(panelButton(page, 'Bottom panel')).toHaveAttribute('aria-pressed', flipped(was))
})

test('under a Russian layout the keys work by their place', async ({ browserName, context, page }) => {
  test.skip(browserName !== 'chromium', 'keys with another layout are sent through the DevTools protocol')
  await ctrlKeysEverywhere(owner)
  const p = await freshProject(daemon, owner, 'russian', 1)
  const t1 = p.tabs[0] as TerminalId
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await page.getByRole('tabpanel').locator('.xterm').click()

  // Ctrl+Shift+D where the Russian layout has В: split right.
  await pressAs(context, page, { code: 'KeyD', key: 'В', keyCode: 68, ctrl: true, shift: true })
  await untilLayout(owner, p.project, (l) => topOf(l, t1)?.kind === 'split', 't1 is split')
  await expect(panes(page)).toHaveCount(2)

  // Ctrl+J where it has О: the bottom panel.
  const was = await pressed(page)
  await pressAs(context, page, { code: 'KeyJ', key: 'о', keyCode: 74, ctrl: true })
  await expect(panelButton(page, 'Bottom panel')).toHaveAttribute('aria-pressed', flipped(was))

  // An entry's shortcut, Alt+Shift+L where it has Д: it opens in the right panel.
  await pressAs(context, page, { code: 'KeyL', key: 'Д', keyCode: 76, alt: true, shift: true })
  await untilLayout(owner, p.project, (l) => l.right.some((d) => d.entry === 'qa-dock'), 'the entry opened')

  // Ctrl+` where it has Ё: the quick terminal.
  await pressAs(context, page, { code: 'Backquote', key: 'ё', keyCode: 192, ctrl: true })
  await expect(overlay(page, 'Quick terminal')).toBeVisible()
})
