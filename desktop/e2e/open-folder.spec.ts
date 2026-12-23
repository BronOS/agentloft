// Opening a project from the project menu's Open a folder…, with the folder from the system's picker (Choose…) or
// typed, then Open: the project is added and opens in a window of its own, and the window it was opened from keeps its
// project; so does picking another project from the menu's list. The presses are a person's: the button goes down, a
// moment passes, and it comes up. The field's folder list is showing when they start, as it is when the dialog opens.
// A tab of another project found by Search all tabs… is shown in that project's window too. Close project closes the
// project's windows while another remains; the last window stays and shows the next open project.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import { daemon, exited, freePort, launch, sandbox, shell, windowAt, type Sandbox } from './fixture.ts'

type Ready = { sb: Sandbox; app: ElectronApplication; port: number; page: Page; local: Client; first: string; chosen: string; done(): Promise<void> }

/** A daemon with one project, the app's window on it, and a folder to open (with a sibling its path is a prefix of,
 * so the field lists both). */
async function ready(): Promise<Ready> {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  const local = await shell(sb)
  const app = await launch(sb)
  const first = join(sb.home, 'harbor')
  const chosen = join(sb.home, 'webhooks')
  for (const f of [first, chosen, `${chosen}-old`]) mkdirSync(f, { recursive: true })
  const project = (await local.call('project.add', { folder: first })).id
  const page = await windowAt(app, `http://localhost:${port}/`)
  await page.goto(`http://localhost:${port}/p/${project}`)
  return {
    sb,
    app,
    port,
    page,
    local,
    first: project,
    chosen,
    done: async () => {
      local.close()
      await app.close().catch(() => {})
      d.stdin?.end()
      await exited(d)
      sb.done()
    },
  }
}

/** A person's press on `target`: down, a moment, up, at its centre as it was when the press began. */
async function press(page: Page, target: Locator): Promise<void> {
  const box = (await target.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(120)
  await page.mouse.up()
}

async function openFolderDialog(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^Project: harbor/ }).click()
  await page.getByRole('menuitem', { name: 'Open a folder…' }).click()
  const ask = page.getByRole('dialog', { name: 'Open a project' })
  await expect(ask.getByRole('listbox', { name: 'Folders' })).toBeVisible()
  return ask
}

/** The daemon keeps the folder's real path (`/tmp` is `/private/tmp` on a Mac): the project is found by its name. */
const added = async (local: Client) => (await local.call('state.sync', {})).projects.find((p) => p.name === 'webhooks')?.id ?? null

/** The project's own window shows it, and the window it was opened from is as it was. */
async function inItsOwnWindow(r: Ready, id: string, name: string): Promise<void> {
  const own = await windowAt(r.app, `http://localhost:${r.port}/p/${id}`)
  await expect(own.getByRole('button', { name: new RegExp(`^Project: ${name}`) })).toBeVisible()
  expect(r.app.windows()).toHaveLength(2)
  await expect(r.page).toHaveURL(new RegExp(`/p/${r.first}$`))
  await expect(r.page.getByRole('button', { name: /^Project: harbor/ })).toBeVisible()
}

async function opened(r: Ready, ask: Locator): Promise<void> {
  await expect(ask).toBeHidden()
  await expect.poll(() => added(r.local)).not.toBeNull()
  await inItsOwnWindow(r, (await added(r.local))!, 'webhooks')
}

test('Choose… opens the system picker on a press, and its folder opens as a project', async () => {
  const r = await ready()
  try {
    await r.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog
    }, r.chosen)
    const ask = await openFolderDialog(r.page)
    await press(r.page, ask.getByRole('button', { name: 'Choose…' }))
    await expect(ask.getByLabel('Folder on this computer')).toHaveValue(r.chosen)
    await press(r.page, ask.getByRole('button', { name: 'Open', exact: true }))
    await opened(r, ask)
  } finally {
    await r.done()
  }
})

test('a typed folder opens as a project on a press of Open, with its completions showing', async () => {
  const r = await ready()
  try {
    const ask = await openFolderDialog(r.page)
    await ask.getByLabel('Folder on this computer').fill(r.chosen)
    await expect(ask.getByRole('option', { name: 'webhooks-old' })).toBeVisible()
    await press(r.page, ask.getByRole('button', { name: 'Open', exact: true }))
    await opened(r, ask)
  } finally {
    await r.done()
  }
})

test("a project picked from the project menu's list opens in its own window, and a second pick brings it forward", async () => {
  const r = await ready()
  try {
    const other = (await r.local.call('project.add', { folder: r.chosen })).id
    const menu = r.page.getByRole('button', { name: /^Project: harbor/ })
    await press(r.page, menu)
    await press(r.page, r.page.getByRole('menuitemradio', { name: /^webhooks/ }))
    await inItsOwnWindow(r, other, 'webhooks')
    await r.page.bringToFront()
    await press(r.page, menu)
    await press(r.page, r.page.getByRole('menuitemradio', { name: /^webhooks/ }))
    await expect.poll(() => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? '')).toContain(`/p/${other}`)
    expect(r.app.windows()).toHaveLength(2)
  } finally {
    await r.done()
  }
})

/** Search all tabs… for `title`, and a press on the hit. */
async function searchAndPick(page: Page, title: string): Promise<void> {
  await press(page, page.getByRole('button', { name: /^Project: harbor/ }))
  await press(page, page.getByRole('menuitem', { name: 'Search all tabs…' }))
  const find = page.getByRole('dialog', { name: 'Search tabs' })
  await find.getByRole('combobox', { name: 'Search tabs' }).fill(title)
  await press(page, find.getByRole('option', { name: new RegExp(title) }))
  await expect(find).toBeHidden()
}

const focusedUrl = (r: Ready) => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? '')

test("a tab of another project found by Search all tabs… opens in that project's window, and this window stays", async () => {
  const r = await ready()
  try {
    const other = (await r.local.call('project.add', { folder: r.chosen })).id
    const tab = async (title: string) =>
      (await r.local.call('terminal.open', { project: other, launch: { kind: 'command', argv: ['sleep', '600'] }, title, cols: 80, rows: 24 })).terminal
    const [first, second] = [await tab('alpha-log'), await tab('beta-log')]
    // No window shows the project: one opens on the tab.
    await searchAndPick(r.page, 'beta-log')
    await inItsOwnWindow(r, other, 'webhooks')
    await expect.poll(() => focusedUrl(r)).toContain(`/p/${other}/t/${second}`)
    // Its window is open: it comes forward and shows the tab; no third window.
    await r.page.bringToFront()
    await searchAndPick(r.page, 'alpha-log')
    await expect.poll(() => focusedUrl(r)).toContain(`/p/${other}/t/${first}`)
    expect(r.app.windows()).toHaveLength(2)
    await expect(r.page).toHaveURL(new RegExp(`/p/${r.first}$`))
  } finally {
    await r.done()
  }
})

async function closeProject(page: Page, name: string): Promise<void> {
  await press(page, page.getByRole('button', { name: new RegExp(`^Project: ${name}`) }))
  // The release closes the project's windows, this one too: it may be gone before the driver has its answer.
  await press(page, page.getByRole('menuitem', { name: 'Close project' })).catch((e: unknown) => {
    if (!page.isClosed()) throw e
  })
}

test("Close project closes the project's windows while another window remains", async () => {
  const r = await ready()
  try {
    const other = (await r.local.call('project.add', { folder: r.chosen })).id
    await press(r.page, r.page.getByRole('button', { name: /^Project: harbor/ }))
    await press(r.page, r.page.getByRole('menuitemradio', { name: /^webhooks/ }))
    const own = await windowAt(r.app, `http://localhost:${r.port}/p/${other}`)
    // A second window onto it ("Open in a new window") closes with it.
    await press(own, own.getByRole('button', { name: /^Project: webhooks/ }))
    await press(own, own.getByRole('menuitem', { name: 'Open in a new window' }))
    await expect.poll(() => r.app.windows().length).toBe(3)
    await closeProject(own, 'webhooks')
    await expect.poll(() => r.app.windows().length).toBe(1)
    await expect(r.page).toHaveURL(new RegExp(`/p/${r.first}$`))
    await expect(r.page.getByRole('button', { name: /^Project: harbor/ })).toBeVisible()
  } finally {
    await r.done()
  }
})

test('Close project in the last window keeps it, showing the next open project', async () => {
  const r = await ready()
  try {
    const other = (await r.local.call('project.add', { folder: r.chosen })).id
    await closeProject(r.page, 'harbor')
    await expect(r.page).toHaveURL(new RegExp(`/p/${other}$`))
    await expect(r.page.getByRole('button', { name: /^Project: webhooks/ })).toBeVisible()
    expect(r.app.windows()).toHaveLength(1)
    // Main knows the window as the project's it shows: opening that project brings this window forward, no other.
    const list = await r.page.evaluate(() => (window as unknown as { agentloft: { windows(): Promise<{ project: string | null }[]> } }).agentloft.windows())
    expect(list.map((w) => w.project)).toEqual([other])
    // Closing that one too leaves the window with no project, and the app running.
    await closeProject(r.page, 'webhooks')
    await expect(r.page.getByText('No project open')).toBeVisible()
    expect(r.app.windows()).toHaveLength(1)
  } finally {
    await r.done()
  }
})
