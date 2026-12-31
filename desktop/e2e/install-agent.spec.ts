// Installing coding agents in the desktop app (ADR 0082): after the button the system's own dialog asks for each agent, worded by
// main from what it read from the daemon (ADR 0023). A Don't Allow installs nothing for that agent, and the other one goes on.
// On another computer's daemon: far.spec.ts. The installers and the agents are stand-ins (`noAgents`).

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import { asked, daemon, exited, freePort, launch, noAgents, sandbox, shell, windowAt, type Sandbox } from './fixture.ts'

type Ready = { sb: Sandbox; app: ElectronApplication; page: Page; local: Client; project: string; done(): Promise<void> }

/** With `SHOTS=<folder>`: the screens as the app draws them. */
const shot = async (page: Page, name: string) => void (process.env.SHOTS && (await page.screenshot({ path: join(process.env.SHOTS, `install-${name}.png`) })))

/** The app's window on an empty project of a computer with no agent, both picked, and what Install approves read. */
async function ready(): Promise<Ready> {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port, noAgents(sb))
  const local = await shell(sb)
  const folder = join(sb.home, 'harbor')
  mkdirSync(folder)
  const project = (await local.call('project.add', { folder })).id
  const app = await launch(sb)
  const done = async () => {
    local.close()
    await app.close().catch(() => {})
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
  try {
    const page = await windowAt(app, `http://localhost:${port}/`)
    for (const name of ['Claude Code', 'Codex']) await page.getByRole('checkbox', { name }).check()
    await expect(page.getByText('Install also approves agentloft’s plugin for Claude Code and Codex')).toBeVisible()
    return { sb, app, page, local, project, done }
  } catch (e) {
    await done()
    throw e
  }
}

/** Answers the system's dialogs: Don't Allow for those whose words name one of `refused`, Allow for the others. */
const answer = (app: ElectronApplication, refused: string[]) =>
  app.evaluate(({ dialog }, no) => {
    const g = globalThis as { asked?: unknown[] }
    g.asked = []
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const o = args.at(-1) as { buttons: string[]; cancelId: number; message: string }
      g.asked!.push(o)
      return { response: no.some((n) => o.message.includes(n)) ? o.cancelId : o.buttons.indexOf('Allow'), checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  }, refused)

/** The agents' plugins that are approved: where from, and on in which projects. */
const approved = async (local: Client) =>
  (await local.call('plugin.list', {})).plugins.filter((p) => /claude|codex/.test(p.id)).map((p) => [p.id, p.source.kind, p.on]).toSorted()
const there = (sb: Sandbox) => ['claude', 'codex'].filter((a) => existsSync(join(sb.home, '.local/bin', a)))
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')

test('both allowed: a dialog for each, in the daemon’s words, then both are installed and ask for a sign-in', async () => {
  const r = await ready()
  try {
    await answer(r.app, [])
    expect(await approved(r.local), 'nothing before the press').toEqual([])
    await r.page.getByRole('button', { name: 'Install both' }).click()
    await expect(r.page.getByText('Sign in to Claude Code, on its own screen below')).toBeVisible({ timeout: 20_000 })
    const said = await asked(r.app)
    expect(said.map((q) => q.message)).toEqual([expect.stringMatching(/^Allow agentloft to install Claude Code [\d.]+\?$/), expect.stringMatching(/^Allow agentloft to install Codex [\d.]+\?$/)])
    expect(said[0]!.detail).toContain('Starts “claude” as you')
    expect(said[1]!.detail).toContain('Starts “codex” as you')
    for (const q of said) {
      expect(q.detail).toContain('It is turned on in harbor.')
      expect(q.defaultId, 'Return is Don’t Allow').toBe(q.cancelId)
    }
    expect(await approved(r.local)).toEqual([
      ['agentloft.claude', 'bundled', [r.project]],
      ['agentloft.codex', 'bundled', [r.project]],
    ])
    await expect(tabs(r.page).filter({ hasText: 'Codex' })).toHaveCount(1, { timeout: 20_000 })
    await expect.poll(() => there(r.sb)).toEqual(['claude', 'codex'])
    await shot(r.page, 'both')
  } finally {
    await r.done()
  }
})

test('Don’t Allow for one: that one is not approved and not installed, the page says so, the other goes on', async () => {
  const r = await ready()
  try {
    await answer(r.app, ['Claude Code'])
    await r.page.getByRole('button', { name: 'Install both' }).click()
    await expect(r.page.getByText('Claude Code was not installed: you did not allow agentloft’s plugin for it.')).toBeVisible()
    expect(await asked(r.app), 'asked about both').toHaveLength(2)
    await shot(r.page, 'one-refused')
    await expect(r.page.getByText('Sign in to Codex, on its own screen below')).toBeVisible({ timeout: 20_000 })
    expect(await approved(r.local)).toEqual([['agentloft.codex', 'bundled', [r.project]]])
    expect(there(r.sb)).toEqual(['codex'])
    await expect(tabs(r.page)).toHaveCount(1)
    // It is still offered, and asks again.
    await answer(r.app, [])
    await r.page.getByRole('button', { name: 'New tab', exact: true }).click()
    await r.page.getByRole('menuitem', { name: 'Claude Code, not installed. Install…' }).click()
    await r.page.getByRole('dialog').getByRole('button', { name: 'Install Claude Code' }).click()
    await expect(r.page.getByText('Sign in to Claude Code, on its own screen below')).toBeVisible({ timeout: 20_000 })
    expect(await asked(r.app)).toHaveLength(1)
    expect(there(r.sb)).toEqual(['claude', 'codex'])
  } finally {
    await r.done()
  }
})

test('Don’t Allow for both: nothing runs, and the question stays', async () => {
  const r = await ready()
  try {
    await answer(r.app, ['Claude Code', 'Codex'])
    await r.page.getByRole('button', { name: 'Install both' }).click()
    await expect(r.page.getByText('Claude Code and Codex were not installed: you did not allow agentloft’s plugin for them.')).toBeVisible()
    await expect(r.page.getByRole('button', { name: 'Install both' })).toBeEnabled()
    await expect(tabs(r.page)).toHaveCount(0)
    expect(await approved(r.local)).toEqual([])
    expect(there(r.sb)).toEqual([])
  } finally {
    await r.done()
  }
})
