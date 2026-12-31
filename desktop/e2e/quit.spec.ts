import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { answerDialogs, asClick, asked, daemon, exited, freePort, launch, sandbox, shell, stubExternal, windowAt } from './fixture.ts'

const quit = (page: import('@playwright/test').Page) =>
  page.evaluate(() => void (window as unknown as { agentloft: { quit(): Promise<void> } }).agentloft.quit())

test('quit keeps or stops', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    // keep (the default): the app goes, agentloft stays.
    let app = await launch(sb)
    let page = await windowAt(app, `http://localhost:${port}/`)
    await answerDialogs(app, 'yes')
    const gone = exited(app.process())
    await quit(page)
    await gone
    expect(d.exitCode, 'keep never stops').toBeNull()
    expect(await fetch(`http://localhost:${port}/`).then((x) => x.ok)).toBe(true)

    const s = await shell(sb)
    await s.call('settings.set', { key: 'whenAppQuits', value: 'stop' })
    s.close()
    // stop, then Cancel: nothing stops, the app stays.
    app = await launch(sb)
    page = await windowAt(app, `http://localhost:${port}/`)
    await answerDialogs(app, 'no')
    await quit(page)
    await expect.poll(async () => (await asked(app)).length).toBe(1)
    const [q] = await asked(app)
    expect(q!.buttons[q!.defaultId]).toBe('Cancel')
    expect(app.process().exitCode).toBeNull()
    expect(d.exitCode).toBeNull()
    // stop, then yes: daemon.stop, the daemon ends cleanly, the app goes.
    await answerDialogs(app, 'yes')
    const bye = exited(app.process())
    await quit(page)
    expect(await exited(d)).toBe(0)
    await bye
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('a stop closes the windows', async () => {
  const sb = sandbox()
  let port = await freePort()
  let d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: sb.home })
    let app = await launch(sb)
    await stubExternal(app)
    const page = await windowAt(app, `http://localhost:${port}/`)
    await asClick(page, (id) => (window as unknown as { agentloft: { openProject(id: string): Promise<void> } }).agentloft.openProject(id), p.id)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    expect(app.windows()).toHaveLength(2)
    // Another device stops agentloft.
    const gone = exited(app.process())
    await s.call('daemon.stop', {})
    expect(await exited(d)).toBe(0)
    if (process.platform !== 'darwin') await gone
    // On macOS the app stays: its windows are saved as it closes them, which the test does not wait on otherwise.
    const file = join(sb.data, 'desktop/windows.json')
    const saved = () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { project: string | null }[]).map((w) => w.project).toSorted() : null)
    await expect.poll(saved).toEqual([null, p.id].toSorted())
    expect(existsSync(join(sb.data, 'run/aloft.sock')), 'nothing started it again').toBe(false)
    // On macOS the app stays without windows, and would take the next launch as its own (one instance): it quits first.
    if (process.platform === 'darwin') await app.close()
    // The next launch, with agentloft running again, brings the windows back.
    port = await freePort()
    d = await daemon(sb, port)
    app = await launch(sb)
    await windowAt(app, `http://localhost:${port}/p/${p.id}`)
    // Both windows open at once; Playwright learns of each a moment later.
    await expect.poll(() => app.windows().length).toBe(2)
    await app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})

test('Quit and stop gives a daemon that does not answer a bounded time, then quits', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    await s.call('settings.set', { key: 'whenAppQuits', value: 'stop' })
    s.close()
    const app = await launch(sb)
    const page = await windowAt(app, `http://localhost:${port}/`)
    await answerDialogs(app, 'yes')
    // The daemon hangs: it takes the request and never answers.
    d.kill('SIGSTOP')
    const bye = exited(app.process())
    await quit(page)
    const ended = await Promise.race([bye.then(() => 'quit'), new Promise((r) => setTimeout(() => r('still there'), 30_000))])
    expect(ended).toBe('quit')
  } finally {
    d.kill('SIGCONT')
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
