import { expect, test } from '@playwright/test'
import { asClick, daemon, exited, freePort, launch, sandbox, shell, windowAt } from './fixture.ts'

// Three tabs; the first is active. One menu command moves one tab, and so does one Ctrl+Tab: neither reaches the page
// twice (a menu item shows its key but never takes it, and the page runs a menu command once).
// The page acts on its keys only once the client calls `listen` (keys.ts) with its command handlers; until the bar and
// tab row land, nothing does, so this waits for them.
test.fixme('one key, one command', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: sb.home })
    for (const title of ['one', 'two', 'three']) {
      await s.call('terminal.open', { project: p.id, launch: { kind: 'command', argv: ['sleep', '600'] }, title, cols: 80, rows: 24 })
    }
    s.close()
    const app = await launch(sb)
    const page = await windowAt(app, `http://localhost:${port}/`)
    await asClick(page, (id) => (window as unknown as { agentloft: { openProject(id: string): Promise<void> } }).agentloft.openProject(id), p.id)
    const w = await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    // Wide enough for the tab row; the page's main region is named after the active tab.
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find((x) => x.webContents.getURL() === url)!.setBounds({ x: 0, y: 0, width: 1200, height: 800 })
    }, w.url())
    const active = () => w.getByRole('main')
    await expect(active()).toHaveAccessibleName('one')
    // What the menu does on a click: the command, sent to the focused project window.
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find((x) => x.webContents.getURL() === url)!.webContents.send('agentloft:command', 'nextTab')
    }, w.url())
    await expect(active()).toHaveAccessibleName('two')
    await w.locator('body').focus()
    await w.keyboard.press('Control+Tab')
    await expect(active()).toHaveAccessibleName('three')
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
