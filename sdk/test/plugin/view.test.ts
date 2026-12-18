// The page module against a window built by hand (view-harness.ts): the handshake, the queue and its caps, requests,
// Esc, effects, the backend's state and blobs.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentloftError } from '../../src/plugin/errors.ts'
import { harness, INIT, NONCE, settle } from './view-harness.ts'

const ready = async (h: ReturnType<typeof harness>, init: unknown = INIT) => {
  h.givePort()
  h.send(init)
  await h.view.ready
}

describe('the page module', () => {
  it('handshake', async () => {
    const h = harness()
    assert.deepEqual(h.parentPosts, [{ type: 'al-ready', nonce: NONCE }], 'al-ready goes to the parent once, with the nonce')
    assert.equal(h.attrs['data-theme'], 'hearth', 'the fragment names the theme before first paint')
    assert.equal(h.attrs['data-scheme'], 'dark')
    void h.view.post({ early: 1 })
    h.givePort('wrong')
    h.givePort(NONCE, { another: 'window' })
    h.send(INIT)
    await settle()
    assert.throws(() => h.view.host, (e: unknown) => AgentloftError.is(e) && e.code === 'unavailable', 'no port from a wrong nonce or another window')
    h.givePort()
    h.givePort()
    await h.view.ready
    assert.equal(h.view.host, 'tab')
    assert.deepEqual(h.view.size, { width: 640, height: 480 })
    assert.deepEqual(await h.next(), { t: 'msg', data: { early: 1 } }, 'a post before the port is sent after init')
    const src = readFileSync(join(import.meta.dirname, '../../view/src/channel.ts'), 'utf8')
    assert.doesNotMatch(src, /\.origin\b/, 'the module never reads event.origin')
    h.close()
  })

  it('a page opened without a fragment sends no al-ready', () => {
    const h = harness('')
    assert.deepEqual(h.parentPosts, [])
    h.close()
  })

  it('a_guest_page_has_no_params', async () => {
    const owner = harness()
    await ready(owner)
    assert.deepEqual(owner.view.params, { file: 'a.txt' })
    owner.close()
    const guest = harness()
    const { params: _, ...init } = INIT
    await ready(guest, { ...init, from: { principal: { kind: 'guest', access: 'read' }, client: 9, project: 'p_one' } })
    assert.equal(guest.view.params, undefined)
    assert.equal(guest.view.from.access, 'read')
    guest.close()
  })

  it('the_page_reads_the_daemons_from_as_access_and_client', async () => {
    const owner = harness()
    await ready(owner)
    assert.deepEqual(owner.view.from, { access: 'owner', client: 7 }, 'nothing else of the daemon\'s From')
    owner.close()
    for (const access of ['read', 'write'] as const) {
      const guest = harness()
      await ready(guest, { ...INIT, from: { principal: { kind: 'guest', access }, client: 9 } })
      assert.deepEqual(guest.view.from, { access, client: 9 })
      guest.close()
    }
    // Not a person: the narrowest access.
    const other = harness()
    await ready(other, { ...INIT, from: { principal: { kind: 'plugin', plugin: 'dev.x' }, client: 3 } })
    assert.deepEqual(other.view.from, { access: 'read', client: 3 })
    other.close()
  })

  it('the_queue_refuses_past_its_cap', async () => {
    const h = harness()
    for (let i = 0; i < 256; i++) await h.view.post({ i })
    await assert.rejects(h.view.post({ i: 256 }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited' && e.reason === 'queueFull')
    const big = 'x'.repeat(1024 * 1024 - 20)
    const h2 = harness()
    for (let i = 0; i < 4; i++) await h2.view.post({ big })
    await assert.rejects(h2.view.post({ big }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited', 'past 4 MiB queued')
    await ready(h)
    for (let i = 0; i < 256; i++) assert.deepEqual(await h.next(), { t: 'msg', data: { i } }, 'in order, none lost')
    h.close()
    h2.close()
  })

  it('a_big_post_is_refused_not_cut', async () => {
    const h = harness()
    await ready(h)
    await assert.rejects(h.view.post({ text: 'x'.repeat(1024 * 1024) }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited')
    await h.view.post({ small: true })
    assert.deepEqual(await h.next(), { t: 'msg', data: { small: true } }, 'the refused post sent nothing')
    h.close()
  })

  it('a_dollar_key_is_refused', async () => {
    const h = harness()
    await ready(h)
    await assert.rejects(h.view.post({ $cc: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    await assert.rejects(h.view.request({ $x: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    await h.view.post({ nested: { $ok: 1 } })
    assert.deepEqual(await h.next(), { t: 'msg', data: { nested: { $ok: 1 } } }, 'only a top-level key is core\'s')
    h.close()
  })

  it('a request is answered by its reply, and an error rejects it', async () => {
    const h = harness()
    await ready(h)
    const one = h.view.request({ q: 1 })
    const sent = await h.next()
    assert.equal(sent['t'], 'msg')
    assert.equal(typeof sent['req'], 'number')
    h.send({ t: 'msg', re: sent['req'], data: { a: 1 } })
    assert.deepEqual(await one, { a: 1 })
    const two = h.view.request({ q: 2 })
    const sent2 = await h.next()
    h.send({ t: 'msg', re: sent2['req'], error: { code: 'refused', message: 'no', reason: 'guest' } })
    await assert.rejects(two, (e: unknown) => AgentloftError.is(e) && e.code === 'refused' && e.reason === 'guest')
    const three = h.view.request({ q: 3 })
    const sent3 = await h.next()
    h.send({ t: 'msg', re: sent3['req'], error: { code: 'brandNew', message: 'later' } })
    await assert.rejects(three, (e: unknown) => AgentloftError.is(e) && e.code === 'failed' && e.reason === 'brandNew', 'an unknown code is failed')
    await assert.rejects(h.view.request({}, { timeoutMs: 60_001 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    await assert.rejects(h.view.request({}, { timeoutMs: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'timeout')
    const ac = new AbortController()
    const four = h.view.request({}, { signal: ac.signal })
    ac.abort()
    await assert.rejects(four, (e: unknown) => AgentloftError.is(e) && e.code === 'cancelled')
    h.close()
  })

  it('messages that come before the first handler are given to it', async () => {
    const h = harness()
    await ready(h)
    h.send({ t: 'msg', data: 1 })
    h.send({ t: 'msg', data: 2 })
    await settle()
    const got: unknown[] = []
    h.view.onMessage((m) => void got.push(m))
    h.send({ t: 'msg', data: 3 })
    await settle()
    assert.deepEqual(got, [1, 2, 3])
    h.close()
  })

  it('the backend going down refuses posts, and coming back reconnects', async () => {
    const h = harness()
    await ready(h)
    const states: string[] = []
    let reconnects = 0
    h.view.onBackend((s) => void states.push(s))
    h.view.onReconnect(() => void reconnects++)
    const waiting = h.view.request({ q: 1 })
    await h.next()
    h.send({ t: 'state', backend: 'down' })
    await assert.rejects(waiting, (e: unknown) => AgentloftError.is(e) && e.reason === 'backendDown')
    await assert.rejects(h.view.post({}), (e: unknown) => AgentloftError.is(e) && e.code === 'unavailable' && e.reason === 'backendDown')
    h.send({ t: 'state', backend: 'up' })
    await settle()
    assert.deepEqual(states, ['down', 'up'])
    assert.equal(reconnects, 1)
    h.close()
  })

  it('Esc goes to the page first, both ways', async () => {
    const h = harness()
    await ready(h)
    const unhandled = h.key({ code: 'Escape', key: 'Escape' })
    assert.deepEqual(await h.next(), { t: 'esc', handled: false }, 'unhandled, the window closes the overlay')
    assert.equal(unhandled.prevented, false)
    const r = h.view.onEscape(() => true)
    const handled = h.key({ code: 'Escape', key: 'Escape' })
    assert.equal(handled.prevented, true)
    h.send({ t: 'esc' })
    assert.deepEqual(await h.next(), { t: 'esc', handled: true }, 'the window asks when focus is outside the frame')
    r.dispose()
    h.send({ t: 'esc' })
    assert.deepEqual(await h.next(), { t: 'esc', handled: false })
    h.close()
  })

  it('openUrl and copy are effects the window answers', async () => {
    const h = harness()
    await ready(h)
    const open = h.view.openUrl('https://example.com/a')
    const act = await h.next()
    assert.deepEqual(act['act'], { kind: 'open', url: 'https://example.com/a' })
    h.send({ t: 'done', id: act['id'] })
    await open
    const copy = h.view.copy('hello')
    const act2 = await h.next()
    assert.deepEqual(act2['act'], { kind: 'copy', text: 'hello' })
    h.send({ t: 'done', id: act2['id'], error: { code: 'refused', message: 'dismissed', reason: 'noGesture' } })
    await assert.rejects(copy, (e: unknown) => AgentloftError.is(e) && e.reason === 'noGesture')
    await assert.rejects(h.view.openUrl('javascript:alert(1)'), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    await assert.rejects(h.view.openUrl('https://u:p@example.com/'), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    assert.equal(h.pending(), 0, 'a refused link sends nothing')
    h.close()
  })

  it('a link clicked in a nested frame opens through the page', async () => {
    const h = harness()
    await ready(h)
    h.windowMessage({ nested: true }, { type: 'al-link', href: 'https://example.com/mail' })
    const act = await h.next()
    assert.deepEqual(act['act'], { kind: 'open', url: 'https://example.com/mail' })
    h.close()
  })

  it('setDirty, theme and host changes', async () => {
    const h = harness()
    await ready(h)
    assert.equal(h.props['--al-accent'], '#123456', 'the colours land as variables')
    h.view.setDirty(true)
    assert.deepEqual(await h.next(), { t: 'dirty', dirty: true })
    const sizes: unknown[] = []
    h.view.onResize((s) => void sizes.push(s))
    h.send({ t: 'host', kind: 'zone', side: 'right', width: 300, height: 900 })
    let themed = ''
    h.view.onTheme((t) => void (themed = t.scheme))
    h.send({ t: 'theme', name: 'sage', scheme: 'light', colors: { accent: '#000000' }, mono: { family: 'X', size: 12 } })
    await settle()
    assert.equal(h.view.host, 'zone')
    assert.deepEqual(sizes, [{ width: 300, height: 900 }])
    assert.equal(themed, 'light')
    assert.equal(h.attrs['data-theme'], 'sage')
    h.close()
  })

  it('blobs: a simple POST under the page\'s ticket, and a URL to read', async () => {
    const h = harness()
    await ready(h)
    const ref = await h.view.blobs.put(new Uint8Array([1, 2, 3]), { type: 'image/png' })
    assert.deepEqual(ref, { id: 'b1', size: 3, type: 'image/png' })
    assert.equal(h.fetched[0]!.url, '/v/ticket/blob?type=image%2Fpng')
    assert.equal(h.fetched[0]!.init.method, 'POST')
    assert.equal(h.fetched[0]!.init.headers, undefined, 'no header, so no preflight')
    assert.equal(h.view.blobUrl(ref), '/v/ticket/blob/b1')
    h.setAnswer({ error: { code: 'limited', message: 'full' } })
    await assert.rejects(h.view.blobs.put(new Uint8Array(1), { type: 'image/png' }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited')
    h.close()
  })

  it('reserved_namespaces_are_unavailable: sendToAgent', async () => {
    const h = harness()
    await assert.rejects(h.view.sendToAgent({ text: 'x' }), (e: unknown) => AgentloftError.is(e) && e.code === 'unavailable')
    h.close()
  })
})
