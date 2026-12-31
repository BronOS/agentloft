import { expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DRAWING } from '@agentloft/sdk/drawing.ts'
import { logFile } from '../src/main/daemon.ts'
import { asClick, daemon, exited, freePort, launch, sandbox, shell, windowAt } from './fixture.ts'

type Opens = { agentloft: { openProject(id: string): Promise<void> } }

// Playwright's `evaluate` reaches the page itself; the line then goes the way it does for a person: console, main, file.
test('a terminal that loses its context leaves a line in the app’s log, and nothing else a page says does', async () => {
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
    await expect(w.locator('.xterm canvas').first()).toBeAttached()
    await w.evaluate(() => {
      console.warn('a page’s own words')
      for (const c of document.querySelectorAll<HTMLCanvasElement>('.xterm canvas')) c.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
    })
    const file = join(dirname(logFile(sb.env, process.platform === 'darwin')), 'app.log')
    const text = () => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return ''
      }
    }
    await expect.poll(text, { timeout: 10_000 }).toContain(DRAWING.fell)
    expect(text()).toContain(DRAWING.lost)
    expect(text()).not.toContain('own words')
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
