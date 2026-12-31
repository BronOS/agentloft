import { expect, test } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { asClick, daemon, exited, freePort, launch, sandbox, shell, windowAt } from './fixture.ts'

type Opens = { agentloft: { openProject(id: string): Promise<void> } }
const mac = process.platform === 'darwin'

test('a command’s own key works in the app, is in the Mac’s menu at once, and is kept for the next start', async () => {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  try {
    const s = await shell(sb)
    const p = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'p-')) })
    await s.call('terminal.open', { project: p.id, launch: { kind: 'command', argv: ['sleep', '600'] }, title: 'one', cols: 80, rows: 24 })
    s.close()
    const home = `http://localhost:${port}/p/${p.id}`
    const open = async () => {
      const app = await launch(sb)
      const first = await windowAt(app, `http://localhost:${port}/`)
      if (!first.url().startsWith(home)) await asClick(first, (i) => (window as unknown as Opens).agentloft.openProject(i), p.id)
      return { app, w: await windowAt(app, home) }
    }
    const one = await open()
    await expect(one.w.locator('.xterm').first()).toBeAttached()
    await one.w.keyboard.press(mac ? 'Meta+Comma' : 'Control+Comma')
    await one.w.getByRole('link', { name: 'Keyboard' }).click()
    await one.w.getByRole('button', { name: 'Change: Search all tabs' }).click()
    const dialog = one.w.getByRole('dialog', { name: 'Search all tabs' })
    await one.w.keyboard.press('Control+Alt+KeyG')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    if (mac) {
      const key = () =>
        one.app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === 'Search all tabs')?.accelerator)
      await expect.poll(key).toBe('Ctrl+Alt+G')
    }
    await one.app.close()

    const two = await open()
    await expect(two.w.locator('.xterm').first()).toBeAttached()
    await two.w.keyboard.press('Control+Alt+KeyG')
    await expect(two.w.getByRole('dialog', { name: 'Search tabs' })).toBeVisible()
    await two.app.close()
  } finally {
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
})
