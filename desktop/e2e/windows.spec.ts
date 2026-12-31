import { expect, test } from '@playwright/test'
import { existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { asClick, asScript, daemon, exited, freePort, launch, running, sandbox, shell, windowAt } from './fixture.ts'

type Opens = { agentloft: { openProject(id: string): Promise<void>; openWindow(id: string): Promise<void> } }
/** As the project list does: on a click. */
const openProject = (page: import('@playwright/test').Page, id: string) =>
  asClick(page, (i) => (window as unknown as Opens).agentloft.openProject(i), id)

test('windows come back', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    s.close()
    let app = await launch(sb)
    const first = await windowAt(app, `http://localhost:${port}/`)
    await openProject(first, p.id)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    expect(app.windows()).toHaveLength(2)
    // Picking it again brings its window forward; no second one.
    await openProject(first, p.id)
    expect(app.windows()).toHaveLength(2)
    const list = await first.evaluate(() => (window as unknown as { agentloft: { windows(): Promise<{ project: string | null; here: boolean }[]> } }).agentloft.windows())
    expect(list.map((w) => [w.project, w.here]).toSorted()).toEqual([[null, true], [p.id, false]].toSorted())
    const bounds = { x: 40, y: 50, width: 900, height: 640 }
    await app.evaluate(({ BrowserWindow }, [b, id]) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))!.setBounds(b)
    }, [bounds, p.id] as const)
    await app.close()
    app = await launch(sb)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    // Both windows open at once; Playwright learns of each a moment later.
    await expect.poll(() => app.windows().length).toBe(2)
    const back = await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))!.getBounds(), p.id)
    expect(back).toEqual(bounds)
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('a project’s window comes back where it was, also in full screen, after it was closed and after a restart', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    s.close()
    let app = await launch(sb)
    let first = await windowAt(app, `http://localhost:${port}/`)
    const at = `http://localhost:${port}/p/${p.id}`
    const bounds = { x: 60, y: 70, width: 900, height: 640 }
    const now = () =>
      app.evaluate(({ BrowserWindow }, id) => {
        const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))
        return w ? { bounds: w.getNormalBounds(), full: w.isFullScreen() } : null
      }, p.id)
    const close = async () => {
      await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))!.close(), p.id)
      await expect.poll(now).toBeNull()
    }
    await openProject(first, p.id)
    await windowAt(app, at)
    await app.evaluate(({ BrowserWindow }, [b, id]) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))!.setBounds(b), [bounds, p.id] as const)
    await close()
    await openProject(first, p.id)
    await windowAt(app, at)
    await expect.poll(now).toEqual({ bounds, full: false })

    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(`/p/${id}`))!.setFullScreen(true), p.id)
    await expect.poll(async () => (await now())?.full).toBe(true)
    await close()
    await app.close()
    app = await launch(sb)
    first = await windowAt(app, `http://localhost:${port}/`)
    await openProject(first, p.id)
    await windowAt(app, at)
    await expect.poll(now, { timeout: 10_000 }).toEqual({ bounds, full: true })

    // Open when the app ends, it comes back by itself, the same.
    await app.close()
    app = await launch(sb)
    await windowAt(app, at)
    await expect.poll(now, { timeout: 10_000 }).toEqual({ bounds, full: true })
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('Open in a new window opens one more window onto the same project', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    s.close()
    const app = await launch(sb)
    const first = await windowAt(app, `http://localhost:${port}/`)
    await openProject(first, p.id)
    const win = await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    const onIt = () => app.windows().filter((w) => w.url().startsWith(`http://localhost:${port}/p/${p.id}`)).length
    expect(onIt()).toBe(1)
    await win.getByRole('button', { name: /^Project: / }).click()
    await win.getByRole('menuitem', { name: 'Open in a new window' }).click()
    await expect.poll(onIt).toBe(2)
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('a throwaway run keeps its windows in its own data folder, and shows no login item', async () => {
  const r = await running()
  try {
    // The person's real profile (here the sandbox's HOME) is never written: windows.json goes beside the data.
    await expect.poll(() => existsSync(join(r.sb.data, 'desktop/windows.json'))).toBe(true)
    expect(existsSync(join(r.sb.home, '.config/agentloft')), 'the real profile').toBe(false)
    const asked = await r.page.evaluate(async () => {
      const b = (window as unknown as { agentloft: { loginItem(): Promise<unknown>; setLoginItem(on: boolean): Promise<unknown> } }).agentloft
      const outcome = (p: Promise<unknown>) => p.then(() => 'answered', () => 'refused')
      return { status: await outcome(b.loginItem()), off: await outcome(b.setLoginItem(false)), on: await outcome(b.setLoginItem(true)) }
    })
    expect(asked).toEqual({ status: 'refused', off: 'refused', on: 'refused' })
  } finally {
    await r.done()
  }
})

test('closing the last window on Linux remembers the windows as they were', async () => {
  test.skip(process.platform === 'darwin', 'on macOS a closed window is a forgotten one; the app stays')
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    s.close()
    let app = await launch(sb)
    const first = await windowAt(app, `http://localhost:${port}/`)
    await openProject(first, p.id)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    // The person closes the start window, then the project's: the app ends with the last one.
    const ended = new Promise((r) => app.process().once('exit', r))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/p/'))!.close())
    await expect.poll(() => app.windows().length).toBe(1)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
    await ended
    app = await launch(sb)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('a script cannot open windows by itself: only a click or a key does', async () => {
  const r = await running()
  try {
    const s = await shell(r.sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(r.sb.dir, 'p-')) })
    s.close()
    const count = () => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    const bySelf = await asScript(r.page, async (id: string) => {
      const b = (window as unknown as Opens).agentloft
      const outcome = (x: Promise<unknown>) => x.then(() => 'answered', () => 'refused')
      return [await outcome(b.openWindow(id)), await outcome(b.openProject(id))]
    }, p.id)
    expect(bySelf).toEqual(['refused', 'refused'])
    expect(await count()).toBe(1)
    await openProject(r.page, p.id)
    expect(await count()).toBe(2)
    // A project agentloft does not have opens nothing, and the page is told why.
    const unknown = await asClick(r.page, (i) => (window as unknown as Opens).agentloft.openProject(i).then(() => 'opened', (e: Error) => e.message), 'p-none')
    expect(unknown).toContain('no such project')
    expect(await count()).toBe(2)
  } finally {
    await r.done()
  }
})

test('a new port in Network moves the app’s windows with it', async () => {
  const sb = sandbox()
  await daemon(sb, 0)
  const c = await shell(sb)
  const { settings } = await c.call('network.get', {})
  const app = await launch(sb)
  try {
    const page = await windowAt(app, `http://localhost:${settings.port}`)
    await expect(page.getByRole('banner')).toBeVisible()
    await page.evaluate(() => (location.href = '/settings/network'))
    await expect(page.getByLabel('Port')).toHaveValue(String(settings.port))
    const port = await freePort()
    await c.call('network.set', { settings: { ...settings, port } })
    await expect(page).toHaveURL(`http://localhost:${port}/settings/network`)
    await expect(page.getByLabel('Port')).toHaveValue(String(port))
  } finally {
    c.close()
    await app.close()
    sb.done()
  }
})
