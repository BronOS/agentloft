// The app is newer than the daemon that runs: it asks, and puts its own in that one's place.

import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { linkSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { asked, BIN, exited, sandbox, type Sandbox, shell, windowAt } from './fixture.ts'
import { spawn } from 'node:child_process'

/** The build under test, as a release of its own: the daemon reads `VERSION` beside itself. */
function release(sb: Sandbox, version: string): string {
  const dir = join(sb.dir, version)
  mkdirSync(dir)
  for (const [name, from] of [['agentloft-daemon', BIN.daemon], ['aloft', BIN.aloft]] as const) {
    try {
      linkSync(from, join(dir, name))
    } catch {
      copyFileSync(from, join(dir, name))
    }
  }
  writeFileSync(join(dir, 'VERSION'), `${version}\n`)
  return dir
}

/** The app asks before its first window is there: the dialog is a stand-in from the start. */
async function start(sb: Sandbox, answer: 'yes' | 'no'): Promise<ElectronApplication> {
  const stub = join(sb.dir, `${answer}.cjs`)
  writeFileSync(stub, `const { dialog } = require('electron')
globalThis.asked = []
dialog.showMessageBox = async (...a) => {
  const o = a.at(-1)
  globalThis.asked.push(o)
  return { response: '${answer}' === 'yes' ? o.buttons.indexOf('Restart') : o.cancelId, checkboxChecked: false }
}
`)
  const show = process.env.AGENTLOFT_E2E_SHOW === '1' || process.platform === 'darwin'
  const app = await electron.launch({ args: ['-r', stub, join(import.meta.dirname, '..'), ...(show ? [] : ['--ozone-platform=headless'])], env: sb.env, cwd: sb.dir })
  sb.track(app.process())
  return app
}

test('an older daemon is replaced once the person says so', async () => {
  const sb = sandbox()
  const [older, newer] = [release(sb, '0.1.0-older'), release(sb, '0.1.1-newer')]
  const d = spawn(join(older, 'agentloft-daemon'), ['--port', '0', '--exit-with-stdin'], { env: sb.env, stdio: ['pipe', 'ignore', 'ignore'] })
  sb.track(d)
  sb.env.AGENTLOFT_DAEMON = join(newer, 'agentloft-daemon')
  sb.env.AGENTLOFT_ALOFT = join(newer, 'aloft')
  try {
    await expect.poll(() => shell(sb).then((s) => (s.close(), true), () => false)).toBe(true)
    // Later: the older one goes on, and its window opens.
    let app = await start(sb, 'no')
    await windowAt(app, 'http://localhost:')
    const [q] = await asked(app)
    expect(q?.message).toBe('Restart agentloft to finish the update?')
    expect(q?.buttons[q.defaultId]).toBe('Later')
    expect(d.exitCode).toBeNull()
    await app.close()

    app = await start(sb, 'yes')
    await windowAt(app, 'http://localhost:')
    expect((await asked(app)).length).toBe(1)
    expect(d.exitCode, 'the older one ended by itself').toBe(0)
    await app.close()

    // The new one runs, so nothing is asked.
    app = await start(sb, 'no')
    await windowAt(app, 'http://localhost:')
    expect(await asked(app)).toEqual([])
    const s = await shell(sb)
    await s.call('daemon.stop', {}).catch(() => {})
    s.close()
    await app.close().catch(() => {})
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
