import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { asClick, daemon, exited, freePort, launch, sandbox, shell, windowAt } from './fixture.ts'

// The title row. On macOS a project window hides the system's title bar and keeps its window buttons, inset at the
// row's left; the row's empty part drags the window and everything in it stays clickable. On Linux the window keeps
// the system's frame (or none, as Hyprland draws), and nothing in the page drags.
// What the system does with the regions (moving the window, zooming it on a double-click) happens outside the page,
// where Playwright cannot reach: these tests check the regions the page declares and the window's own options.

type Opens = { agentloft: { openProject(id: string): Promise<void> } }
const mac = process.platform === 'darwin'

/** The page's app-region of each element `sel` matches. */
const regions = (page: Page, sel: string) =>
  page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => getComputedStyle(e).getPropertyValue('app-region') || getComputedStyle(e).getPropertyValue('-webkit-app-region')), sel)

test('the title row is the window’s title bar on macOS, and its buttons click', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    await s.call('terminal.open', { project: p.id, launch: { kind: 'command', argv: ['sleep', '600'] }, title: 'one', cols: 80, rows: 24 })
    s.close()
    const app = await launch(sb)
    const first = await windowAt(app, `http://localhost:${port}/`)
    await asClick(first, (i) => (window as unknown as Opens).agentloft.openProject(i), p.id)
    const w = await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    const own = (fn: string) =>
      app.evaluate(({ BrowserWindow, app: running }, [id, f]) => {
        const win = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes(`/p/${id}`))!
        if (f === 'big') win.setBounds({ x: 0, y: 0, width: 1200, height: 800 })
        // macOS cancels full screen for a window of an app in the background (another app is in front while the
        // tests run): the app and the window come forward first.
        if (f === 'full') {
          running.focus({ steal: true })
          win.focus()
          win.setFullScreen(true)
        }
        if (f === 'window') win.setFullScreen(false)
        return { full: win.isFullScreen(), buttons: process.platform === 'darwin' ? win.getWindowButtonPosition() : null }
      }, [p.id, fn] as const)
    await own('big')
    const row = w.locator('.titlerow')
    await expect(row.getByRole('button', { name: /^Projects|/ }).first()).toBeVisible()
    await expect(w.locator('.tabline').getByRole('tab', { name: /one/ })).toBeVisible()

    // The project menu and Share in the row; the tabs in the centre's card, right below (ADR 0066).
    const top = await row.boundingBox()
    const tabs = await w.locator('.tabline').boundingBox()
    expect(top!.y).toBe(0)
    expect(tabs!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    await expect(row.getByRole('button', { name: 'Share' })).toBeVisible()

    if (mac) {
      // The system's window buttons, inset in the row, and the row's left room for them.
      expect((await own('')).buttons).toEqual({ x: 14, y: 13 })
      expect(await w.evaluate(() => document.documentElement.dataset.titlebar)).toBe('inset')
      expect(await regions(w, '.titlerow')).toEqual(['drag'])
      // Everything in the row is clicked, never dragged; the tab row never drags (pressing there reorders tabs).
      const inside = await regions(w, '.titlerow > :not(.grow)')
      expect(inside.length).toBeGreaterThan(3)
      expect(new Set(inside)).toEqual(new Set(['no-drag']))
      expect(new Set(await regions(w, '.tabline, .tabline *'))).not.toContain('drag')
      const pad = () => w.locator('.titlerow').evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft))
      expect(await pad()).toBeGreaterThanOrEqual(70)
      // Full screen: no window buttons, so no room left for them.
      // (macOS animates into full screen and out: the window says so once it is there.)
      await own('full')
      await expect.poll(async () => (await own('')).full, { timeout: 10_000 }).toBe(true)
      await expect.poll(pad).toBeLessThan(20)
      await own('window')
      await expect.poll(async () => (await own('')).full, { timeout: 10_000 }).toBe(false)
      await expect.poll(pad).toBeGreaterThanOrEqual(70)
    } else {
      expect(await w.evaluate(() => document.documentElement.dataset.titlebar)).toBeUndefined()
      expect(new Set(await regions(w, '.titlerow, .titlerow *'))).not.toContain('drag')
    }

    // Its buttons are buttons: the project menu opens, Share opens its dialog.
    await row.locator('.proj').click()
    await expect(w.getByRole('menu')).toBeVisible()
    await w.keyboard.press('Escape')
    await row.getByRole('button', { name: 'Share' }).click()
    await expect(w.getByRole('dialog')).toBeVisible()
    await w.keyboard.press('Escape')

    if (mac) {
      // An overlay that fills the window keeps the title row clear: its header, and the ✕ at its left, are never under
      // the window buttons (which take the clicks there, whatever the page draws).
      const o = await shell(sb)
      await o.call('overlay.open', { project: p.id, launch: { kind: 'shell' }, title: 'Over', size: 100, cols: 100, rows: 30 })
      o.close()
      const header = w.locator('dialog.ovl[open] > .fh')
      await expect(header).toBeVisible()
      const fh = (await header.boundingBox())!
      const top = (await row.boundingBox())!
      expect(fh.y).toBeGreaterThanOrEqual(top.y + top.height)
      const x = (await header.getByRole('button', { name: /^Close/ }).first().boundingBox())!
      expect(x.y).toBeGreaterThanOrEqual(top.height)
      expect(fh.y + fh.height).toBeLessThanOrEqual(800)
    }
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
