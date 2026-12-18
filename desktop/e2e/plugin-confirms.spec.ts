// In the desktop app, a plugin setting that lets the plugin run a program, and showing a plugin to a project's guests,
// both ask the system's own dialog after core's (ADR 0023), worded from what main reads from the daemon itself. A no
// there saves nothing.

import { cpSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import { answerDialogs, asked, daemon, exited, freePort, launch, sandbox, shell, windowAt, type Sandbox } from './fixture.ts'

const PLUGINS = resolve(import.meta.dirname, '../../plugins')
const PLUGIN = 'test.runtime'

type Ready = { sb: Sandbox; port: number; app: ElectronApplication; page: Page; local: Client; project: string; done(): Promise<void> }

/** A daemon with the test runtime linked and on in one project, and the app's window on its plugin page. */
async function ready(): Promise<Ready> {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port, [])
  const local = await shell(sb)
  const folder = join(sb.home, 'harbor')
  mkdirSync(folder, { recursive: true })
  const project = (await local.call('project.add', { folder })).id
  const dir = join(sb.home, 'plugins', PLUGIN)
  cpSync(join(PLUGINS, PLUGIN), dir, { recursive: true })
  const staged = await local.call('plugin.link', { path: dir })
  await local.call('plugin.approve', { stage: staged.stage, enableIn: project })
  const app = await launch(sb)
  const page = await windowAt(app, `http://localhost:${port}/`)
  await page.goto(`http://localhost:${port}/p/${project}`)
  await page.goto(`http://localhost:${port}/settings/plugin/${PLUGIN}`)
  return {
    sb,
    port,
    app,
    page,
    local,
    project,
    done: async () => {
      local.close()
      await app.close().catch(() => {})
      d.stdin?.end()
      await exited(d)
      sb.done()
    },
  }
}

const info = async (local: Client) => (await local.call('plugin.list', {})).plugins.find((p) => p.id === PLUGIN)!

/** Types a program into the plugin's "Extra tool" field and allows it in core's dialog. */
async function allowTool(page: Page, program: string): Promise<void> {
  await page.getByLabel('Extra tool').fill(program)
  await page.getByRole('button', { name: 'Save…' }).click()
  const grant = page.getByRole('dialog', { name: `Let Test runtime use ${program}?` })
  // The button arms after a moment; Playwright waits for it to be enabled.
  await grant.getByRole('button', { name: 'Allow and save' }).click()
}

test('a setting that runs a program asks the system first; Allow saves it, Don’t Allow saves nothing', async () => {
  const r = await ready()
  try {
    await answerDialogs(r.app, 'no')
    await allowTool(r.page, '/usr/bin/env')
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    expect((await info(r.local)).grants.some((g) => g.key === 'tool')).toBe(false)

    await r.page.getByRole('dialog', { name: /^Let Test runtime use/ }).getByRole('button', { name: 'Cancel' }).click()
    await answerDialogs(r.app, 'yes')
    await allowTool(r.page, '/usr/bin/env')
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    const [q] = await asked(r.app)
    expect(`${q!.message} ${q!.detail}`).toContain('Test runtime')
    await expect.poll(async () => (await info(r.local)).grants.find((g) => g.key === 'tool')?.value).toBe('/usr/bin/env')
  } finally {
    await r.done()
  }
})

test('showing a plugin to a project’s guests asks the system first; Don’t Allow leaves it hidden', async () => {
  const r = await ready()
  try {
    const guests = r.page.getByRole('switch', { name: 'Guests see it in harbor' })
    await answerDialogs(r.app, 'no')
    await guests.click()
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    expect((await info(r.local)).guests).toEqual([])

    await answerDialogs(r.app, 'yes')
    await guests.click()
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    const [q] = await asked(r.app)
    expect(`${q!.message} ${q!.detail}`).toContain('Test runtime')
    await expect.poll(async () => (await info(r.local)).guests).toEqual([r.project])
  } finally {
    await r.done()
  }
})
