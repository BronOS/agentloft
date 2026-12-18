import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@agentloft/sdk/protocol.gen.ts'
import { WebSocketServer } from 'ws'
import { daemon, exited, freePort, running } from './fixture.ts'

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
    // The window shows the blocked load's empty page (its title follows a moment after the failed load).
    await expect.poll(async () => (await shown())[0]![1]).not.toBe('agentloft')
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

// The daemon goes away between its welcome and its state: main's sync fails. It must not keep that dead connection
// (no reconnect, every ticket refused, the old port trusted); it lets go and looks again.
test('a connection that dies before its state is not kept', async () => {
  const r = await running()
  const socket = join(r.sb.data, 'run/aloft.sock')
  let fake: { wss: WebSocketServer; server: ReturnType<typeof createServer> } | null = null
  let again: Awaited<ReturnType<typeof daemon>> | null = null
  try {
    r.d.kill('SIGKILL')
    await exited(r.d)
    const ticket = () => r.page.evaluate(() => (window as unknown as { agentloft: { ticket(): Promise<unknown> } }).agentloft.ticket().then(() => 'answered', () => 'refused'))
    await expect.poll(ticket).toBe('refused')
    // In the daemon's place for a moment: the welcome main expects, then the connection drops at the first request.
    rmSync(socket, { force: true })
    const server = createServer()
    const wss = new WebSocketServer({ server })
    let dropped = 0
    wss.on('connection', (ws) => {
      let n = 0
      ws.on('message', () => {
        if (n++ === 0) ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, principal: { kind: 'localShell' }, connection: 1, client: '', port: r.port }))
        else {
          dropped++
          ws.terminate()
        }
      })
    })
    await new Promise<void>((ok) => server.listen(socket, ok))
    fake = { wss, server }
    await expect.poll(() => dropped, { timeout: 15_000 }).toBeGreaterThan(0)
    fake.wss.close()
    await new Promise<void>((ok) => fake!.server.close(() => ok()))
    fake = null
    rmSync(socket, { force: true })
    // The daemon is back: main finds it again, and tickets are served.
    again = await daemon(r.sb, r.port)
    await expect.poll(ticket, { timeout: 15_000 }).toBe('answered')
  } finally {
    fake?.wss.close()
    fake?.server.close()
    await r.app.close().catch(() => {})
    if (again) {
      again.stdin?.end()
      await exited(again)
    }
    await r.done()
  }
})

test('a daemon back on another port takes its windows with it', async () => {
  const r = await running()
  let again: Awaited<ReturnType<typeof daemon>> | null = null
  try {
    r.d.kill('SIGKILL')
    await exited(r.d)
    const port = await freePort()
    again = await daemon(r.sb, port)
    const urls = () => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()))
    await expect.poll(urls, { timeout: 15_000 }).toEqual([`http://localhost:${port}/`])
  } finally {
    await r.app.close().catch(() => {})
    if (again) {
      again.stdin?.end()
      await exited(again)
    }
    await r.done()
  }
})
