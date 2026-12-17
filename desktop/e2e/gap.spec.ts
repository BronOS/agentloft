import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { daemon, exited, running } from './fixture.ts'

// While the daemon is away, its port is anyone's. A window that loads in that gap must reach nothing there: a page
// from another program would be trusted once the daemon is back.
test('nothing loads while the daemon is away, and the window comes back with it', async () => {
  const r = await running()
  let squat: ReturnType<typeof createServer> | null = null
  let again: Awaited<ReturnType<typeof daemon>> | null = null
  try {
    // The daemon dies (no goodbye); main notices, and the bridge refuses until it is back.
    r.d.kill('SIGKILL')
    await exited(r.d)
    const bridge = () => r.page.evaluate(() => (window as unknown as { agentloft: { windows(): Promise<unknown> } }).agentloft.windows().then(() => 'answered', () => 'refused'))
    await expect.poll(bridge).toBe('refused')
    // Another program takes the port, for pages and for WebSockets.
    const hits: string[] = []
    squat = createServer((req, res) => {
      hits.push(req.url ?? '')
      res.end('<h1>not agentloft</h1>')
    })
    squat.on('upgrade', (req, sock) => {
      hits.push(`upgrade ${req.url}`)
      sock.destroy()
    })
    await new Promise<void>((ok) => squat!.listen(r.port, ok))
    // The window reloads: the load is refused before it leaves the app.
    const failed = await r.app.evaluate(({ BrowserWindow }, url) => {
      const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.webContents
      const failed = new Promise<number>((ok) => wc.once('did-fail-load', (_e, code) => ok(code)))
      wc.reload()
      return failed
    }, r.page.url())
    expect(failed).toBe(-20) // ERR_BLOCKED_BY_CLIENT
    // The page's own WebSocket retries were refused the same way, before and after the reload.
    expect(hits).toEqual([])
    await new Promise<void>((ok) => squat!.close(() => ok()))
    squat = null
    const shown = () => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => [w.webContents.getURL(), w.getTitle()]))
    // The window shows the blocked load's empty page.
    expect((await shown())[0]![1]).not.toBe('agentloft')
    // The daemon is back on its port: main finds it, and the window loads again by itself.
    again = await daemon(r.sb, r.port)
    await expect.poll(shown, { timeout: 15_000 }).toEqual([[`http://localhost:${r.port}/`, 'agentloft']])
    await expect.poll(bridge).toBe('answered')
    expect(hits).toEqual([])
  } finally {
    squat?.close()
    await r.app.close().catch(() => {})
    if (again) {
      again.stdin?.end()
      await exited(again)
    }
    await r.done()
  }
})
