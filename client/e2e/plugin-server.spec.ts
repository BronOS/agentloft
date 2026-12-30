// A server's address in a plugin's settings (ADR 0076): the person types it, reads where things go, and allows it. The
// plugin gets that address and no other, and a changed address asks again.

import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { PluginId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from './fixture.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject } from './goals/layout-helpers.ts'
import { linkAndApprove, pluginDaemon, signInTrusted } from './goals/plugin-helpers.ts'

const ID = 'dev.test.asks' as PluginId
const MANIFEST = {
  api: 2, id: ID, name: 'Sorter', version: '1.0.0', sdk: '^1.0', scope: 'app', main: 'main.ts',
  capabilities: { net: ['$setting:model'] },
  contributes: {
    commands: [{ name: 'sorter', summary: 'Asks the model server.' }],
    settings: {
      fields: [
        { key: 'model', type: 'server', label: 'Model server', description: 'Where your model answers.' },
        { key: 'apiKey', type: 'secret', label: 'API key' },
      ],
    },
  },
}
const MAIN = `import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('sorter', async () => {
      try {
        const r = await ctx.net.server('model', { path: 'models', bearer: 'apiKey' })
        return { stdout: new TextDecoder().decode(r.bytes) }
      } catch (e) {
        return { stdout: String((e as { reason?: string }).reason) }
      }
    })
  },
})
`

let daemon: Daemon
let model: Server
let at: string
test.beforeAll(async () => {
  model = createServer((req, res) => res.end(`${req.url} ${req.headers.authorization ?? 'no key'}`))
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done))
  at = `http://127.0.0.1:${(model.address() as AddressInfo).port}`
  daemon = await pluginDaemon()
})
test.afterAll(async () => {
  await daemon?.stop()
  model?.close()
})

test('a server’s address is asked about, saved, and asked about again when it changes', async ({ context, page }) => {
  const client = await daemon.trusted()
  const { project } = await freshProject(daemon, client, 'sorted', 1)
  const dir = join(daemon.home, 'plugins', ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(MANIFEST))
  writeFileSync(join(dir, 'main.ts'), MAIN)
  await linkAndApprove(daemon, dir, [project])
  let run = 0
  const sorter = async () => {
    const { stdout } = await client.call('command.run', { run: ++run, name: 'sorter', argv: [], cwd: daemon.home, project })
    return Buffer.from(stdout ?? '', 'base64').toString()
  }
  expect(await sorter()).toBe('notSet')

  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugin/${ID}`)
  const field = page.getByLabel('Model server')
  const ask = page.getByRole('dialog', { name: /Let Sorter use/ })
  const save = page.getByRole('button', { name: 'Save…' })
  await field.fill('studio.local:8080')
  await save.click()
  await expect(ask).toContainText('an address starts with http:// or https://')
  await ask.getByRole('button', { name: 'Cancel' }).click()

  await field.fill(`${at}/v1/`)
  await save.click()
  await expect(ask).toContainText(`Send what it works with to ${at} and read the answers`)
  await expect(ask).toContainText('others on the network')
  expect(await sorter()).toBe('notSet')
  await ask.getByRole('button', { name: 'Allow and save' }).click()
  await expect(ask).toBeHidden()
  await expect(field).toHaveValue(`${at}/v1`)
  expect(await sorter()).toBe('/v1/models no key')

  await page.getByLabel('API key').fill('k3y')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(sorter).toBe('/v1/models Bearer k3y')

  await field.fill('http://10.1.2.3:8080')
  await save.click()
  await expect(ask).toContainText('http://10.1.2.3:8080')
  await ask.getByRole('button', { name: 'Cancel' }).click()
  expect(await sorter()).toBe('/v1/models Bearer k3y')
})
