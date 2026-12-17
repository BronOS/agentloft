import { expect, test } from '@playwright/test'
import { daemon, freePort, launch, sandbox, shell, windowAt } from './fixture.ts'

// Three tabs; the first is active. One menu command moves one tab, and so does one Ctrl+Tab: neither reaches the page
// twice (a menu item shows its key but never takes it, and the page runs a menu command once).
test('one key, one command', async () => {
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
    await page.evaluate((id) => (window as unknown as { agentloft: { openProject(id: string): Promise<void> } }).agentloft.openProject(id), p.id)
    const w = await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    const active = () => w.getByRole('tab', { selected: true })
    await w.getByRole('tab', { name: /one/ }).click()
    await expect(active()).toHaveText(/one/)
    // What the menu does on a click: the command, sent to the focused project window.
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find((x) => x.webContents.getURL() === url)!.webContents.send('agentloft:command', 'nextTab')
    }, w.url())
    await expect(active()).toHaveText(/two/)
    await w.keyboard.press('Control+Tab')
    await expect(active()).toHaveText(/three/)
    await app.close()
  } finally {
    d.stdin?.end()
    sb.done()
  }
})
