// Plugin views at the wire, no browser: what `view.attach` answers, the headers and the reach of the `/v/` ticket
// route and of `/sdk/`, and what a guest may attach. Black-box: a real daemon, the test plugins linked by the trusted
// device (the token file's), and plain HTTP.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { Client } from '../../src/client.ts'
import { buildDaemon, root, startDaemon, type Daemon } from './daemon.ts'

const PLUGINS = join(root, 'plugins')
// The daemon under test is a copy in a temporary folder, so the Deno a debug build finds beside it is not there: name the
// one `scripts/fetch-deno` put in the target folder.
const DENO = join(process.env.CARGO_TARGET_DIR ?? join(root, 'target'), 'runtime', 'deno')
const KNOBS = { idleMs: 3_000, backoffMs: [200, 400, 800], stopGraceMs: 2_000, readyMs: 10_000, denoPath: DENO }

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : [p]
  })
}

describe('the test plugins themselves', () => {
  it('test.hidden is test.runtime with its own manifest: backend and view byte for byte', () => {
    for (const part of ['backend', 'view']) {
      const a = files(join(PLUGINS, 'test.runtime', part)).map((f) => relative(join(PLUGINS, 'test.runtime'), f)).toSorted()
      const b = files(join(PLUGINS, 'test.hidden', part)).map((f) => relative(join(PLUGINS, 'test.hidden'), f)).toSorted()
      assert.deepEqual(b, a, `${part}: the same files`)
      for (const f of a)
        assert.ok(readFileSync(join(PLUGINS, 'test.runtime', f)).equals(readFileSync(join(PLUGINS, 'test.hidden', f))), `${f} differs`)
    }
  })

  it('test.hidden is not guest-aware, and its command does not clash', () => {
    const hidden = JSON.parse(readFileSync(join(PLUGINS, 'test.hidden', 'plugin.json'), 'utf8'))
    const runtime = JSON.parse(readFileSync(join(PLUGINS, 'test.runtime', 'plugin.json'), 'utf8'))
    assert.equal(hidden.guests, undefined)
    assert.deepEqual(runtime.guests, { aware: true })
    assert.notEqual(hidden.contributes.commands[0].name, runtime.contributes.commands[0].name)
  })
})

describe('views at the wire', () => {
  let d: Daemon
  let owner: Client
  let origin: string
  let placement: number
  let runtimeDir: string

  before(async () => {
    buildDaemon()
    d = await startDaemon({ args: ['--plugin-test', JSON.stringify(KNOBS)] })
    // The daemon answers on `localhost` (another host name is sent there), as the client's windows load it.
    origin = d.url.replace(/^ws:/, 'http:').replace(/\/ws$/, '').replace('//127.0.0.1:', '//localhost:')
    owner = await Client.connect(d.url, d.tokens.owner)
    const link = async (name: string) => {
      const dir = join(d.dir, 'plugins', name)
      mkdirSync(join(d.dir, 'plugins'), { recursive: true })
      cpSync(join(PLUGINS, name), dir, { recursive: true })
      const staged = await owner.call('plugin.link', { path: dir })
      await owner.call('plugin.approve', { stage: staged.stage, enableIn: d.projects.p1 })
      return dir
    }
    await link('test.provider')
    runtimeDir = await link('test.runtime')
    // A dotfile in the view folder: never served.
    writeFileSync(join(runtimeDir, 'view', '.env'), 'SECRET=never-served\n')
    const r = await owner.call('command.run', { run: 1, name: 'probe', argv: ['open-view', 'zone', 'wire'], cwd: '/', project: d.projects.p1 })
    const answer = JSON.parse(Buffer.from(r.stdout, 'base64').toString('utf8'))
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const views = (await owner.call('state.sync', {})).views ?? []
    placement = answer.placement ?? views.find((v) => v.plugin === 'test.runtime')!.placement
  }, { timeout: 600_000 })

  after(() => {
    owner?.close()
    d?.stop()
  })

  async function attach(client: Client) {
    return client.call('view.attach', { placement })
  }

  it('view.attach answers a ticket URL with the fragment for the theme', async () => {
    const a = await attach(owner)
    assert.match(a.url, /^\/v\/[^/]+\/test\.runtime@1\.0\.0\/view\/index\.html#al=[^.]+\.[^.]+\.[^.]+$/)
    assert.ok(a.url.includes(`#al=${a.nonce}.`))
  })

  it('the page comes with its own header set: sandbox first, cross-origin readable, never stored', async () => {
    const { url } = await attach(owner)
    const res = await fetch(new URL(url, origin), { redirect: 'manual' })
    assert.equal(res.status, 200, `${url}: ${res.status} ${res.headers.get('location') ?? ''}`)
    const csp = res.headers.get('content-security-policy') ?? ''
    assert.match(csp, /^sandbox allow-scripts(;|$)/)
    for (const directive of ["default-src 'none'", "form-action 'none'", "base-uri 'none'", 'worker-src blob:'])
      assert.ok(csp.includes(directive), `CSP has ${directive}: ${csp}`)
    assert.ok(!csp.includes("'self'"), `no 'self' in ${csp}`)
    assert.match(csp, /frame-ancestors http:\/\/(localhost|127\.0\.0\.1):\d+/)
    assert.match(csp, /script-src [^;]*\/sdk\//)
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
    assert.match(res.headers.get('cache-control') ?? '', /no-store/)
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(res.headers.get('set-cookie'), null)
  })

  it('a ticket reaches only its plugin’s declared view folder', async () => {
    const { url } = await attach(owner)
    const base = new URL(url, origin)
    const ticket = base.pathname.split('/')[2]!
    const at = (path: string) => fetch(new URL(`/v/${ticket}/${path}`, origin), { redirect: 'manual' }).then((r) => r.status)
    assert.equal(await at('test.runtime@1.0.0/view/panel.js'), 200)
    for (const path of [
      'test.runtime@1.0.0/plugin.json',
      'test.runtime@1.0.0/backend/main.ts',
      'test.runtime@1.0.0/view/.env',
      'test.runtime@1.0.0/view/../plugin.json',
      'test.runtime@1.0.0/view/%2e%2e/plugin.json',
      'test.provider@1.0.0/backend/main.ts',
      'test.runtime@9.9.9/view/index.html',
    ])
      assert.equal(await at(path), 404, path)
    // A made-up ticket: 404, the same answer, no hint.
    assert.equal(await fetch(new URL(`/v/not-a-ticket/test.runtime@1.0.0/view/index.html`, origin)).then((r) => r.status), 404)
  })

  it('/sdk/1/ is the newest of major 1, revalidated; an exact version is immutable', async () => {
    const alias = await fetch(new URL('/sdk/1/view.js', origin))
    assert.equal(alias.status, 200, `/sdk/1/view.js: ${alias.status}`)
    assert.match(alias.headers.get('cache-control') ?? '', /no-cache/)
    assert.ok(alias.headers.get('etag'), 'an ETag')
    assert.equal(alias.headers.get('access-control-allow-origin'), '*')
    const index = await fetch(new URL('/sdk/1.0.0-dev/index.json', origin))
    if (index.status === 200) {
      assert.match(index.headers.get('cache-control') ?? '', /immutable/)
    } else {
      // Once 1.0.0 is cut the dev release is gone and the exact version is 1.0.0.
      const exact = await fetch(new URL('/sdk/1.0.0/index.json', origin))
      assert.equal(exact.status, 200)
      assert.match(exact.headers.get('cache-control') ?? '', /immutable/)
    }
  })

  it('a guest attaches nothing of a plugin it may not see', async () => {
    const guest = await Client.connect(d.url, d.tokens.reader)
    try {
      // Not marked visible: hidden, and the zone is never a guest's host anyway.
      await assert.rejects(attach(guest), { code: 'refused' })
      await owner.call('plugin.visibility', { plugin: 'test.runtime', project: d.projects.p1, guests: true })
      await owner.call('plugin.visibility', { plugin: 'test.provider', project: d.projects.p1, guests: true })
      await assert.rejects(attach(guest), { code: 'refused' })
      const snap = await guest.call('state.sync', {})
      assert.ok(!(snap.views ?? []).some((v) => v.placement === placement), 'no zone view in a guest snapshot')
    } finally {
      guest.close()
    }
  })

  it('a ticket dies when the plugin is turned off', async () => {
    const { url } = await attach(owner)
    const page = new URL(url, origin)
    assert.equal((await fetch(page)).status, 200)
    await owner.call('plugin.enable', { plugin: 'test.runtime', project: d.projects.p1, on: false })
    // Off closes its views; the ticket goes with them. Wait for the state, not a clock.
    let status = (await fetch(page)).status
    for (let i = 0; i < 200 && status !== 404; i++) {
      await new Promise((r) => setTimeout(r, 25))
      status = (await fetch(page)).status
    }
    assert.equal(status, 404)
  })
})
