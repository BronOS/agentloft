// What the Step 3.2 goal specs share: the layout as the daemon holds it (read over the public sdk), the window's parts
// by role and name (the table the bar, the panels and the overlays keep, taken from the mock-ups), and keys sent the way
// a Russian keyboard sends them. Nothing here reads the client's own code: a spec sees what a person sees.

export { ctrlKeysEverywhere } from '../pages.ts'
import { mkdirSync } from 'node:fs'
import { type BrowserContext, type Locator, type Page } from '@playwright/test'
import { Client } from '@agentloft/sdk/client.ts'
import type {
  Launch,
  MenuEntry,
  MoveTo,
  ProjectId,
  StateSnapshot,
  TabInfo,
  TerminalId,
} from '@agentloft/sdk/protocol.gen.ts'
import {
  terminalsOnly,
  type TerminalItem as Item,
  type TerminalLayout as Layout,
  type TerminalTop as Top,
} from '@agentloft/sdk/layout.ts'
import { secretOf, type Daemon } from '../fixture.ts'
import { expect } from './helpers.ts'

// ── The daemon's side ──

/** A project's layout and its `rev`, from a fresh `state.sync`. */
export async function layoutOf(client: Client, project: ProjectId): Promise<{ rev: number; layout: Layout }> {
  const snapshot = await client.call('state.sync', {})
  const found = snapshot.layouts.find((l) => l.project === project)
  if (!found) throw new Error(`no layout for ${project}`)
  return { rev: found.rev, layout: terminalsOnly(found.layout) }
}

/** Waits until the project's layout passes `check`; answers it. A wait for a state, never for a time. */
export async function untilLayout(
  client: Client,
  project: ProjectId,
  check: (layout: Layout) => boolean,
  message: string,
): Promise<Layout> {
  let last: Layout | null = null
  await expect
    .poll(
      async () => {
        last = (await layoutOf(client, project)).layout
        return check(last)
      },
      { message },
    )
    .toBe(true)
  return last!
}

/** Every terminal under a top-row item, in order. */
export function terminalsOf(item: Top | Item): TerminalId[] {
  if (item.kind === 'pane') return [item.terminal]
  if (item.kind === 'split') return item.children.flatMap(terminalsOf)
  return item.members.flatMap(terminalsOf)
}

/** The top-row item that holds `terminal`, if it is in the main area. */
export function topOf(layout: Layout, terminal: TerminalId): Top | undefined {
  return layout.main.find((t) => terminalsOf(t).includes(terminal))
}

/** Every terminal the layout places anywhere: main, the panels, the overlay stack. */
export function placed(layout: Layout): TerminalId[] {
  return [
    ...layout.main.flatMap(terminalsOf),
    ...[...layout.left, ...layout.right, ...layout.bottom].map((d) => d.terminal),
    ...layout.overlays.map((o) => o.terminal),
  ]
}

export async function tabOf(client: Client, terminal: TerminalId): Promise<TabInfo | undefined> {
  return (await client.call('state.sync', {})).tabs.find((t) => t.terminal === terminal)
}

/** A new project of its own under HOME with `n` shell tabs t1 … tn, so a test starts from a flat row nobody else
 * touched. */
export async function freshProject(
  daemon: Daemon,
  owner: Client,
  name: string,
  n: number,
): Promise<{ project: ProjectId; tabs: TerminalId[] }> {
  const folder = `${daemon.home}/${name}`
  mkdirSync(folder, { recursive: true })
  const project = (await owner.call('project.add', { folder })).id
  const tabs: TerminalId[] = []
  for (let i = 1; i <= n; i++) tabs.push(await open(owner, project, `t${i}`))
  return { project, tabs }
}

/** Opens a terminal over the sdk, as another window would: a shell unless `launch` says otherwise. */
export async function open(
  client: Client,
  project: ProjectId,
  title: string,
  o: { launch?: Launch; place?: MoveTo } = {},
): Promise<TerminalId> {
  const params = { project, launch: o.launch ?? { kind: 'shell' as const }, title, cols: 100, rows: 30 }
  return (await client.call('terminal.open', o.place ? { ...params, place: o.place } : params)).terminal
}

/** A command that writes every byte it gets to `file` at once (raw mode: no line to wait for), and nothing to its
 * screen. Where a key lands is then a file a spec can read. */
export function catTo(file: string): Launch {
  return { kind: 'command', argv: ['sh', '-c', `stty raw -echo; exec cat > '${file}'`] }
}

/** Adds entries to the end of the New tab menu. */
export async function addEntries(client: Client, ...entries: MenuEntry[]): Promise<void> {
  const menu = (await client.call('state.sync', {})).settings!.newTabMenu
  await client.call('settings.set', { key: 'newTabMenu', value: [...menu, ...entries] })
}

/** A guest of `link` (an invite made by the owner), connected over the sdk as the guest page is. */
export async function guestClient(daemon: Daemon, link: string): Promise<Client> {
  const res = await fetch(`${daemon.url}/auth/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: daemon.url },
    body: JSON.stringify({ kind: 'invite', secret: secretOf(link) }),
  })
  if (!res.ok) throw new Error(`redeem invite: ${res.status}`)
  const { credential } = (await res.json()) as { credential: string }
  return Client.connect(`${daemon.url.replace('http', 'ws')}/ws`, credential)
}

export type Snapshot = StateSnapshot

// ── The window, by role and name ──

/** The row of top tabs. */
export const tabRow = (page: Page): Locator => page.getByRole('tablist', { name: 'Tabs' })

/** A top tab (a plain tab, a split or a group) whose label has `name` as a word. */
export const topTab = (page: Page, name: string): Locator =>
  tabRow(page).getByRole('tab', { name: new RegExp(`(^|\\W)${escape(name)}(\\W|$)`) })

/** ▾ of the n-th group or split in the row (the caret is the tab's neighbour, named by its count). */
export const caret = (page: Page, kind: 'group' | 'split', nth = 0): Locator =>
  tabRow(page)
    .getByRole('button', { name: kind === 'group' ? /tabs in the group/ : /panes in the split/ })
    .nth(nth)

/** The menu on show: a tab's menu, a submenu or ▾'s list. The last one opened is on top. */
export const menu = (page: Page): Locator => page.getByRole('menu').last()

/** A pane of a split, by its title. */
export const pane = (page: Page, title: string): Locator => page.getByRole('group', { name: title, exact: true })

/** The panes the selected top tab draws. */
export const panes = (page: Page): Locator => page.getByRole('tabpanel').getByRole('group')

/** The text of the terminal inside `where` (a pane, a panel or an overlay). */
export const textOf = (where: Locator): Locator => where.locator('.xterm-rows')

/** Clicks into the terminal inside `where` (a person's act: it gets the keys) and types a line. */
export async function typeInto(page: Page, where: Locator, line: string): Promise<void> {
  await where.locator('.xterm').click()
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

export const bottomPanel = (page: Page): Locator => page.getByRole('region', { name: 'Bottom panel' })
export const rightPanel = (page: Page): Locator => page.getByRole('complementary', { name: 'Right panel' })
export type Side = 'left' | 'right' | 'bottom'
/** A panel's strip: a button for each thing in it, there while the panel is hidden too. */
export const strip = (page: Page, side: Side): Locator => page.getByRole('toolbar', { name: `In the ${side} panel` })
/** A thing's button on the strip; `aria-pressed` says whether it is on show. */
export const inStrip = (page: Page, side: Side, name: string | RegExp): Locator => strip(page, side).getByRole('button', { name })
/** The buttons of what a panel shows, in the strip's order. */
export const shownIn = (page: Page, side: Side): Locator => strip(page, side).getByRole('button', { pressed: true })
/** Shows a thing with a click on its button; one on show already is left as it is (a click would hide it). */
export async function showIn(page: Page, side: Side, name: string | RegExp): Promise<void> {
  const b = inStrip(page, side, name)
  if ((await b.getAttribute('aria-pressed')) !== 'true') await b.click()
  await expect(b).toHaveAttribute('aria-pressed', 'true')
}
/** The menu of a thing in a panel, by a right click on its button. */
export async function menuIn(page: Page, side: Side, name: string): Promise<Locator> {
  await inStrip(page, side, name).click({ button: 'right' })
  const shown = page.getByRole('menu', { name: `${name}: panel` })
  await expect(shown).toBeVisible()
  return shown
}
/** Closes a thing in a panel: Delete on its button. */
export const closeIn = (page: Page, side: Side, name: string): Promise<void> => inStrip(page, side, name).press('Delete')
/** The bar's button that shows or hides a panel; `aria-pressed` says which. */
export const panelButton = (page: Page, which: 'Bottom panel' | 'Right panel' | 'Left panel'): Locator =>
  page.getByRole('button', { name: which, exact: true })

/** An overlay, by its title. */
export const overlay = (page: Page, title: string | RegExp): Locator => page.getByRole('dialog', { name: title })
/** The bar's mark for overlays running out of sight. */
export const mark = (page: Page): Locator => page.getByRole('button', { name: /overlays? running out of sight/ })

/** Right-clicks a top tab and answers its menu. */
export async function tabMenu(page: Page, name: string): Promise<Locator> {
  await topTab(page, name).click({ button: 'right' })
  const m = menu(page)
  await expect(m).toBeVisible()
  return m
}

/** Opens a submenu item (Split ▸, Group ▸) of the menu on show and answers the submenu. */
export async function submenu(page: Page, item: RegExp): Promise<Locator> {
  const before = await page.getByRole('menu').count()
  await menu(page).getByRole('menuitem', { name: item }).click()
  await expect(page.getByRole('menu')).toHaveCount(before + 1)
  return menu(page)
}

// ── Keys as another keyboard layout sends them ──

type Mods = { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }

/** Presses a key as a Russian layout sends it: the physical `code` of the Latin key, the Cyrillic `key`. Chromium only
 * (the DevTools protocol). */
export async function pressAs(
  context: BrowserContext,
  page: Page,
  stroke: { code: string; key: string; keyCode: number } & Mods,
): Promise<void> {
  const cdp = await context.newCDPSession(page)
  const modifiers = (stroke.alt ? 1 : 0) | (stroke.ctrl ? 2 : 0) | (stroke.meta ? 4 : 0) | (stroke.shift ? 8 : 0)
  const base = { modifiers, code: stroke.code, key: stroke.key, windowsVirtualKeyCode: stroke.keyCode }
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  await cdp.detach()
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Waits until `file` exists and ends with `tail`; answers its text. */
export async function fileEndingWith(read: () => string | null, tail: string, message: string): Promise<string> {
  let text = ''
  await expect
    .poll(
      () => {
        text = read() ?? ''
        return text.endsWith(tail)
      },
      { message },
    )
    .toBe(true)
  return text
}
