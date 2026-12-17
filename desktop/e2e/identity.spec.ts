import { expect, test } from '@playwright/test'
import { chmodSync, mkdirSync, readdirSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as net } from 'node:net'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@agentloft/sdk/protocol.gen.ts'
import { WebSocketServer } from 'ws'
import { freePort, launch, sandbox, windowAt } from './fixture.ts'

// Something else holds the socket's place and the port. The app must not connect to the socket unless its folder is
// ours and 0700, must not take a welcome from something that is not our daemon, and never loads a page from the port.
for (const mode of [0o755, 0o700]) {
  test(`a squatter gets nothing (run folder ${mode.toString(8)})`, async () => {
    const sb = sandbox()
    const run = join(sb.data, 'run')
    mkdirSync(run)
    chmodSync(run, mode)
    let socketHits = 0
    const fake = net((c) => {
      socketHits++
      c.end('HTTP/1.1 200 OK\r\n\r\nnot a daemon')
    })
    await new Promise<void>((ok) => fake.listen(join(run, 'aloft.sock'), ok))
    let pageHits = 0
    const port = await freePort()
    const squat = http((_req, res) => {
      pageHits++
      res.end('<h1>not agentloft</h1>')
    })
    await new Promise<void>((ok) => squat.listen(port, '127.0.0.1', ok))
    const app = await launch(sb, ['--port', String(port)])
    try {
      await windowAt(app, 'agentloft-app://first-run/')
      expect(app.windows()).toHaveLength(1)
      expect(pageHits, 'no page load from the port').toBe(0)
      if (mode !== 0o700) expect(socketHits, 'a folder that is not 0700 is not even tried').toBe(0)
      // Only the folder the squatter sat in, and the app's own profile (a throwaway run keeps it beside the data).
      expect(readdirSync(sb.data).filter((n) => n !== 'desktop')).toEqual(['run'])
    } finally {
      await app.close()
      fake.close()
      squat.close()
      sb.done()
    }
  })
}

// A program on our own socket that speaks the protocol well but is not our daemon's local shell: it welcomes the app
// as some other principal and names a port of its own. The app takes nothing from it.
test('a squatter that speaks the protocol gets nothing', async () => {
  const sb = sandbox()
  const run = join(sb.data, 'run')
  mkdirSync(run, { mode: 0o700 })
  let pageHits = 0
  const port = await freePort()
  const squat = http((_req, res) => {
    pageHits++
    res.end('<h1>not agentloft</h1>')
  })
  await new Promise<void>((ok) => squat.listen(port, '127.0.0.1', ok))
  const server = http()
  const wss = new WebSocketServer({ server })
  let hellos = 0
  wss.on('connection', (ws) =>
    ws.on('message', () => {
      hellos++
      ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, principal: { kind: 'owner', device: 'd1', trusted: false }, connection: 1, client: '', port }))
    }),
  )
  await new Promise<void>((ok) => server.listen(join(run, 'aloft.sock'), ok))
  const app = await launch(sb)
  try {
    await windowAt(app, 'agentloft-app://first-run/')
    expect(hellos, 'the app did ask').toBeGreaterThan(0)
    expect(app.windows()).toHaveLength(1)
    expect(pageHits, 'no page load from the port it named').toBe(0)
  } finally {
    await app.close()
    wss.close()
    server.close()
    squat.close()
    sb.done()
  }
})
