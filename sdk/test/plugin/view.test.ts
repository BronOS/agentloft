// The page module against a window built by hand (view-harness.ts): the handshake, the queue and its caps, requests,
// Esc, effects, the backend's state and blobs.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { AgentloftError } from '../../src/plugin/errors.ts'
import { guardDrops } from '../../view/src/drops.ts'
import { harness, INIT, NONCE, settle } from './view-harness.ts'

type H = ReturnType<typeof harness>

/** The window's side of one post: the page's next message is a post, answered `done`; gives it without its id. */
const answered = async (h: H, p: Promise<void>): Promise<Record<string, unknown>> => {
  const m = await h.next()
  assert.equal(typeof m['post'], 'number', 'a post carries its id')
  h.send({ t: 'done', id: m['post'] })
  await p
  const { post: _, ...rest } = m
  return rest
}

const ready = async (h: H, init: unknown = INIT) => {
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
    const early = h.view.post({ early: 1 })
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
    assert.deepEqual(await answered(h, early), { t: 'msg', data: { early: 1 } }, 'a post before the port is sent after init')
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
    assert.equal(owner.view.reveal, undefined, 'a browser shows nothing in a file manager')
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

  it('a_file_view_reads_its_file_through_the_window', async () => {
    const h = harness()
    assert.throws(() => h.view.file, (e: unknown) => AgentloftError.is(e) && e.code === 'unavailable', 'known once ready')
    await ready(h, { ...INIT, host: 'file', backend: 'down', file: { name: 'retry.ts', line: 12, readOnly: true } })
    const file = h.view.file!
    assert.deepEqual([h.view.host, file.name, file.line, file.readOnly], ['file', 'retry.ts', 12, true])

    // The window reads it, so a stopped backend is no reason to refuse.
    const text = file.text()
    const ask = await h.next()
    assert.deepEqual(ask, { t: 'read', id: ask['id'], form: 'text' })
    h.send({ t: 'read', id: ask['id'], text: '' })
    assert.equal(await text, '', 'an empty file is a text')

    const bytes = file.bytes()
    const { id } = await h.next()
    h.send({ t: 'read', id, bytes: new Uint8Array([1, 2, 255]).buffer })
    assert.deepEqual(await bytes, new Uint8Array([1, 2, 255]))

    const none = file.text()
    h.send({ t: 'read', id: (await h.next())['id'], error: { code: 'failed', reason: 'notText', message: 'not text' } })
    await assert.rejects(none, (e: unknown) => AgentloftError.is(e) && e.code === 'failed' && e.reason === 'notText')

    const at: number[] = []
    file.onLine((line) => at.push(line))
    h.send({ t: 'file', line: 40 })
    await settle()
    assert.deepEqual([at, file.line], [[40], 40])
    h.close()
  })

  it('a_read_nobody_waits_for_is_taken_back', async () => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.bin', readOnly: false } })
    assert.equal(h.view.file!.line, undefined)
    const stop = new AbortController()
    const p = h.view.file!.bytes({ signal: stop.signal })
    const { id } = await h.next()
    stop.abort()
    await assert.rejects(p, (e: unknown) => AgentloftError.is(e) && e.code === 'cancelled')
    assert.deepEqual(await h.next(), { t: 'cancel', id })
    h.send({ t: 'read', id, bytes: new ArrayBuffer(1) })
    await settle()
    await assert.rejects(h.view.file!.text({ timeoutMs: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'timeout')
    await assert.rejects(h.view.file!.text({ timeoutMs: 0 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    h.close()
  })

  /** A page that may change its file and has read it: its text, numbered 1. */
  const editing = async (text = 'one') => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.txt', readOnly: false } })
    const read = h.view.file!.text()
    h.send({ t: 'read', id: (await h.next())['id'], text, at: 1 })
    await read
    return { h, file: h.view.file! }
  }

  it('the page says when the keys come to it and leave it', async () => {
    const h = harness()
    h.keys(true)
    await ready(h)
    assert.deepEqual(await h.next(), { t: 'here', here: true }, 'they came while it loaded')
    h.keys(false)
    assert.deepEqual(await h.next(), { t: 'here', here: false })
    h.keys(true)
    assert.deepEqual(await h.next(), { t: 'here', here: true })
    h.close()
  })

  it('typed_text_goes_to_the_window_soon_after_an_edit_and_at_once_when_the_person_leaves', async () => {
    const { h, file } = await editing()
    file.edited('one t')
    file.edited('one tw')
    await settle()
    assert.equal(h.pending(), 0, 'not on every key')
    assert.deepEqual(await h.next(), { t: 'edited', text: 'one tw', at: 1 }, 'the latest text, once')
    file.edited('one two')
    h.leave()
    assert.deepEqual(await h.next(), { t: 'edited', text: 'one two', at: 1 })
    assert.deepEqual(await h.next(), { t: 'save', asked: false })
    h.leave()
    file.edited('one two')
    h.leave()
    await settle()
    assert.equal(h.pending(), 0, 'nothing new: nothing said')
    // The window asks before it closes the pane.
    file.edited('one two three')
    h.send({ t: 'flush', id: 5 })
    assert.deepEqual(await h.next(), { t: 'edited', text: 'one two three', at: 1 })
    assert.deepEqual(await h.next(), { t: 'flushed', id: 5 })
    // A second read is of the window's text, with what was typed until then.
    file.edited('four')
    void file.text().catch(() => {})
    assert.equal((await h.next())['t'], 'edited')
    assert.equal((await h.next())['t'], 'read')
    h.close()
  })

  it('a_page_that_takes_notes_marks_them_and_tells_where_they_are', async () => {
    const { h, file } = await editing()
    const at = { line: 2, column: 0, endLine: 2, endColumn: 3, quote: 'two' }
    const shown: unknown[] = []
    const revealed: number[] = []
    // Notes that were there before the page took them.
    h.send({ t: 'notes', notes: [{ id: 4, number: 1, ...at }] })
    await settle()
    const notes = file.takeNotes({ show: (n) => shown.push(n), reveal: (id) => revealed.push(id) })
    assert.deepEqual(await h.next(), { t: 'takesNotes', on: true })
    assert.deepEqual(shown, [[{ id: 4, number: 1, ...at }]])
    h.send({ t: 'toNote', id: 4 })
    await settle()
    assert.deepEqual(revealed, [4])

    notes.selected({ ...at, quote: 'x'.repeat(5000) }, { left: 1, top: 2, bottom: 3 })
    const said = await h.next()
    assert.deepEqual({ ...said, passage: (said['passage'] as { quote: string }).quote.length }, { t: 'selected', passage: 4000, at: { left: 1, top: 2, bottom: 3 } })
    notes.selected(null)
    assert.deepEqual(await h.next(), { t: 'selected', passage: null })
    notes.moved([{ id: 4, ...at, line: 3, endLine: 3 }])
    notes.moved([{ id: 4, gone: true }])
    notes.pressed(4)
    assert.deepEqual(await h.next(), { t: 'pressed', id: 4 })
    h.send({ t: 'flush', id: 9 })
    assert.deepEqual(await h.next(), { t: 'moved', notes: [{ id: 4, gone: true }] }, 'the last one, before the window is answered')
    assert.deepEqual(await h.next(), { t: 'flushed', id: 9 })

    // Out of its overlay nothing is told.
    h.send({ t: 'notes', notes: null })
    await settle()
    assert.equal(shown.at(-1), null)
    notes.selected(at)
    notes.moved([{ id: 4, gone: true }])
    notes.dispose()
    assert.deepEqual(await h.next(), { t: 'takesNotes', on: false })
    h.close()
  })

  it('a_page_with_an_item_takes_notes_by_their_place_in_its_text', async () => {
    const h = harness()
    const shown: unknown[] = []
    const revealed: number[] = []
    // It asks before the window is there: that waits.
    const notes = h.view.takeNotes({ show: (n) => shown.push(n), reveal: (id) => revealed.push(id) })
    await ready(h)
    assert.deepEqual(await h.next(), { t: 'takesNotes', on: true })
    const at = { start: 4, end: 7, quote: 'two' }
    // Until the window has shown its notes there are none here: a page that is no item's is never asked for any.
    notes.selected(at)
    h.send({ t: 'notes', notes: [{ id: 4, number: 1, ...at }] })
    h.send({ t: 'toNote', id: 4 })
    await settle()
    assert.deepEqual([shown, revealed, h.pending()], [[null, [{ id: 4, number: 1, ...at }]], [4], 0])
    // Nothing goes but what a passage is.
    notes.selected({ ...at, quote: 'x'.repeat(5000), line: 1 } as never, { left: 1, top: 2, bottom: 3 })
    const said = (await h.next()) as { passage: { quote: string } }
    assert.deepEqual({ ...said, passage: { ...said.passage, quote: said.passage.quote.length } }, { t: 'selected', passage: { start: 4, end: 7, quote: 4000 }, at: { left: 1, top: 2, bottom: 3 } })
    notes.moved([{ id: 4, ...at, start: 5, end: 8 }])
    // The keys leave the page: what waited goes.
    h.leave()
    assert.deepEqual(await h.next(), { t: 'moved', notes: [{ id: 4, start: 5, end: 8, quote: 'two' }] })
    h.send({ t: 'notes', notes: null })
    await settle()
    notes.selected(at)
    notes.pressed(4)
    notes.dispose()
    assert.deepEqual(await h.next(), { t: 'takesNotes', on: false })
    h.close()
  })

  it('a_new_text_is_told_and_one_that_crosses_an_edit_never_replaces_what_is_typed', async () => {
    const { h, file } = await editing()
    h.send({ t: 'change', text: 'nobody listens', at: 2 })
    await settle()
    file.edited('one!')
    assert.deepEqual(await h.next(), { t: 'edited', text: 'one!', at: 1 }, 'still typed over the first text')

    const seen: string[] = []
    file.onChange((t) => seen.push(t))
    h.send({ t: 'change', text: 'theirs', at: 3 })
    await settle()
    file.edited('theirs!')
    assert.deepEqual(await h.next(), { t: 'edited', text: 'theirs!', at: 3 })

    file.edited('theirs!!')
    h.send({ t: 'change', text: 'newer', at: 4 })
    assert.deepEqual(await h.next(), { t: 'edited', text: 'theirs!!', at: 3 }, 'handed over as typed over the older text')
    // The window answers with the page's own text under a new number: nothing to show anew.
    h.send({ t: 'change', text: 'theirs!!', at: 5 })
    await settle()
    file.edited('theirs!!!')
    assert.deepEqual(await h.next(), { t: 'edited', text: 'theirs!!!', at: 5 })
    assert.deepEqual(seen, ['theirs'])
    h.close()
  })

  it('a_page_of_bytes_hears_that_the_disk_has_others', async () => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.png', readOnly: true } })
    let heard = 0
    const on = h.view.file!.onBytesChange(() => heard++)
    h.send({ t: 'bytes' })
    await settle()
    assert.equal(heard, 1)
    on.dispose()
    h.send({ t: 'bytes' })
    await settle()
    assert.equal(heard, 1)
    h.close()
  })

  it('ctrl_or_cmd_and_s_saves_and_the_plugin_never_hears_it', async () => {
    const { h, file } = await editing()
    const heard: unknown[] = []
    h.view.onKey((c) => heard.push(c))
    file.edited('two')
    assert.equal(h.key({ code: 'KeyS', key: 's', ctrlKey: true }).prevented, true)
    assert.equal((await h.next())['t'], 'edited')
    assert.deepEqual(await h.next(), { t: 'save', asked: true })
    assert.equal(h.key({ code: 'KeyS', key: 's', metaKey: true }).prevented, true)
    assert.equal((await h.next())['t'], 'save', 'also with nothing new: a failed save is tried again')
    assert.equal(h.key({ code: 'KeyS', key: 's', metaKey: true, shiftKey: true }).prevented, false)
    assert.equal(heard.length, 0)
    h.close()
    const only = harness()
    await ready(only, { ...INIT, host: 'file', file: { name: 'a.txt', readOnly: true } })
    only.view.onKey((c) => heard.push(c))
    only.key({ code: 'KeyS', key: 's', ctrlKey: true })
    assert.equal(heard.length, 1, 'a page that cannot change its file keeps its key')
    only.close()
  })

  const B = { code: 'KeyB', ctrl: false, alt: false, shift: false, meta: true }
  const press = { code: 'KeyB', key: 'b', metaKey: true }
  const bolds = async (keys: object = { bold: B }) => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.md', readOnly: false }, keys: { app: [B], declared: [], ...keys } })
    return h
  }

  it('the_key_for_bold_is_the_page_s_when_it_uses_it_and_else_the_app_s', async () => {
    const h = await bolds()
    const app = { t: 'key', chord: B }
    assert.equal(h.key(press).prevented, true)
    assert.deepEqual(await h.next(), app, 'nobody asked for it')
    let typing = true
    const asked: string[] = []
    const first = h.view.file!.onBold(() => (asked.push('first'), typing))
    const then = h.view.file!.onBold(() => (asked.push('then'), false))
    assert.equal(h.key(press).prevented, true, 'also for the browser, which has a bold of its own')
    // Held down: once, and the app gets none of it.
    h.key({ ...press, repeat: true } as never)
    await settle()
    assert.deepEqual([asked, h.pending()], [['then', 'first'], 0])
    typing = false
    h.key(press)
    assert.deepEqual(await h.next(), app)
    assert.equal(asked.length, 4)
    // The app's other keys are asked of nobody, and nor is one like it.
    h.key({ ...press, altKey: true })
    typing = true
    then.dispose()
    first.dispose()
    h.key(press)
    assert.deepEqual(await h.next(), app)
    assert.equal(asked.length, 4)
    h.close()
  })

  it('a_handler_for_bold_that_throws_did_not_use_the_key', async (t) => {
    const h = await bolds()
    const later: (() => void)[] = []
    h.view.file!.onBold(() => {
      throw new Error('no editor yet')
    })
    const tick = t.mock.method(globalThis, 'queueMicrotask', (fn: () => void) => void later.push(fn))
    const pressed = h.key(press)
    tick.mock.restore()
    assert.equal(pressed.prevented, true, 'not the browser’s either')
    assert.deepEqual(await h.next(), { t: 'key', chord: B })
    assert.throws(() => later.forEach((fn) => fn()), /no editor yet/, 'reported later')
    h.close()
  })

  it('a_page_that_is_not_told_the_key_for_bold_never_has_it', async () => {
    const h = await bolds({})
    let asked = 0
    h.view.file!.onBold(() => (asked++, true))
    h.key(press)
    assert.deepEqual(await h.next(), { t: 'key', chord: B })
    // Told while it is open, and taken away again when the person gives it to a command.
    h.send({ t: 'keys', app: [B], declared: [], bold: B })
    await settle()
    h.key(press)
    await settle()
    assert.deepEqual([asked, h.pending()], [1, 0])
    h.send({ t: 'keys', app: [B], declared: [] })
    await settle()
    h.key(press)
    assert.deepEqual(await h.next(), { t: 'key', chord: B })
    assert.equal(asked, 1)
    h.close()
  })

  it('an_edit_needs_a_text_it_is_based_on_and_a_file_that_may_change', async () => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.txt', readOnly: false } })
    const refused = (code: string, reason?: string) => (e: unknown) => AgentloftError.is(e) && e.code === code && e.reason === reason
    assert.throws(() => h.view.file!.edited('x'), refused('badParams'))
    h.close()
    const { h: w, file } = await editing()
    assert.throws(() => file.edited('x'.repeat(16 * 1024 * 1024 + 1)), refused('limited', 'tooBig'))
    w.close()
    const only = harness()
    await ready(only, { ...INIT, host: 'file', file: { name: 'a.txt', readOnly: true } })
    assert.throws(() => only.view.file!.edited('x'), refused('refused', 'readOnly'))
    only.close()
  })

  const refused = (code: string, reason?: string) => (e: unknown) => AgentloftError.is(e) && e.code === code && e.reason === reason
  const besides = async (readOnly = false, more: object = {}) => {
    const h = harness()
    await ready(h, { ...INIT, host: 'file', file: { name: 'a.md', readOnly, ...more } })
    return { h, file: h.view.file! }
  }

  it('a_picture_near_the_file_comes_as_a_blob_and_which_files_are_there_as_a_list', async () => {
    const { h, file } = await besides(true)
    const picture = file.picture('images/a.png')
    const ask = await h.next()
    assert.deepEqual(ask, { t: 'picture', id: ask['id'], path: 'images/a.png' })
    h.send({ t: 'read', id: ask['id'], bytes: new Uint8Array([1, 2]).buffer, type: 'image/png' })
    const blob = await picture
    assert.deepEqual([blob.type, new Uint8Array(await blob.arrayBuffer())], ['image/png', new Uint8Array([1, 2])])

    const none = file.picture('no.png')
    h.send({ t: 'read', id: (await h.next())['id'], error: { code: 'failed', reason: 'notFound', message: 'there is no such file' } })
    await assert.rejects(none, refused('failed', 'notFound'))

    const there = file.hasFiles(['a.md', '/b.md'])
    const which = await h.next()
    assert.deepEqual(which, { t: 'hasFiles', id: which['id'], paths: ['a.md', '/b.md'] })
    h.send({ t: 'read', id: which['id'], there: [true, false] })
    assert.deepEqual(await there, [true, false])

    // One nobody waits for is taken back.
    const stop = new AbortController()
    const late = file.picture('b.png', { signal: stop.signal })
    const { id } = await h.next()
    stop.abort()
    await assert.rejects(late, refused('cancelled'))
    assert.deepEqual(await h.next(), { t: 'cancel', id })

    assert.deepEqual(await file.hasFiles([]), [], 'nothing to ask')
    await assert.rejects(file.hasFiles(Array.from({ length: 201 }, () => 'a')), refused('badParams'))
    await assert.rejects(file.hasFiles([1] as never), refused('badParams'))
    await assert.rejects(file.picture(null as never), refused('badParams'))
    assert.equal(h.pending(), 0, 'none of it went to the window')
    h.close()
  })

  it('a_link_and_a_picture_to_save_are_answered_by_the_window', async () => {
    const { h, file } = await besides()
    const link = file.openLink('docs/x.md', { line: 3, split: true })
    const ask = await h.next()
    assert.deepEqual(ask, { t: 'follow', id: ask['id'], path: 'docs/x.md', line: 3, split: true })
    h.send({ t: 'done', id: ask['id'] })
    assert.equal(await link, undefined)
    const again = file.openLink('docs/x.md')
    h.send({ t: 'done', id: (await h.next())['id'], error: { code: 'cancelled', message: 'no' } })
    await assert.rejects(again, refused('cancelled'))
    // The window used the person's act up, and hears once that the page knows it.
    h.send({ t: 'used' })
    assert.deepEqual(await h.next(), { t: 'heard' })

    // Only the picture's own bytes go, not the rest of the buffer they are in.
    const saved = file.savePicture(new Uint8Array([9, 1, 2, 9]).subarray(1, 3), 'a.png')
    const save = await h.next()
    assert.deepEqual(new Uint8Array(save['bytes'] as ArrayBuffer), new Uint8Array([1, 2]))
    assert.deepEqual({ ...save, bytes: null }, { t: 'addPicture', id: save['id'], name: 'a.png', bytes: null })
    h.send({ t: 'done', id: save['id'], path: 'images/a.png' })
    assert.equal(await saved, 'images/a.png')

    for (const line of [0, 1.5, -1, '3']) await assert.rejects(file.openLink('a.md', { line: line as number }), refused('badParams'))
    await assert.rejects(file.savePicture(new Uint8Array(), 'a.png'), refused('badParams'))
    await assert.rejects(file.savePicture('bytes' as never, 'a.png'), refused('badParams'))
    await assert.rejects(file.savePicture(new Uint8Array(20 * 1024 * 1024 + 1), 'a.png'), refused('limited', 'tooBig'))
    const { h: only, file: shown } = await besides(true)
    await assert.rejects(shown.savePicture(new Uint8Array([1]), 'a.png'), refused('refused', 'readOnly'))
    assert.deepEqual([h.pending(), only.pending()], [0, 0])
    h.close()
    only.close()
  })

  it('a_page_keeps_a_small_value_for_the_next_page_of_its_pane', async () => {
    const { h, file } = await besides()
    assert.equal(file.kept, undefined)
    file.keep({ mode: 'raw' })
    assert.deepEqual(await h.next(), { t: 'keep', value: { mode: 'raw' } })
    file.keep('x'.repeat(1022))
    assert.equal(((await h.next())['value'] as string).length, 1022)
    assert.throws(() => file.keep('x'.repeat(1023)), refused('limited', 'tooBig'))
    assert.throws(() => file.keep('é'.repeat(512)), refused('limited', 'tooBig'), 'in bytes')
    for (const no of [undefined, 1n, () => {}]) assert.throws(() => file.keep(no as never), refused('badParams'))
    assert.equal(h.pending(), 0)
    h.close()
    const { h: next, file: after } = await besides(false, { kept: { mode: 'raw' } })
    assert.deepEqual(after.kept, { mode: 'raw' })
    next.close()
  })

  it('a_view_that_is_not_a_file_s_has_no_file', async () => {
    const h = harness()
    await ready(h)
    assert.equal(h.view.file, undefined)
    h.close()
  })

  it('the_queue_refuses_past_its_cap', async () => {
    const h = harness()
    const queued: Promise<void>[] = []
    for (let i = 0; i < 256; i++) queued.push(h.view.post({ i }))
    await assert.rejects(h.view.post({ i: 256 }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited' && e.reason === 'queueFull')
    const big = 'x'.repeat(1024 * 1024 - 20)
    const h2 = harness()
    // Never connected: these wait out a short deadline.
    for (let i = 0; i < 4; i++) void h2.view.post({ big }, { timeoutMs: 50 }).catch(() => {})
    await assert.rejects(h2.view.post({ big }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited', 'past 4 MiB queued')
    await ready(h)
    for (let i = 0; i < 256; i++) assert.deepEqual(await answered(h, queued[i]!), { t: 'msg', data: { i } }, 'in order, none lost')
    h.close()
    h2.close()
  })

  it('a_big_post_is_refused_not_cut', async () => {
    const h = harness()
    await ready(h)
    await assert.rejects(h.view.post({ text: 'x'.repeat(1024 * 1024) }), (e: unknown) => AgentloftError.is(e) && e.code === 'limited')
    assert.deepEqual(await answered(h, h.view.post({ small: true })), { t: 'msg', data: { small: true } }, 'the refused post sent nothing')
    h.close()
  })

  it('a_post_waits_for_the_daemon_and_rejects_with_its_refusal', async () => {
    const h = harness()
    await ready(h)
    const ok = h.view.post({ n: 1 })
    const m = await h.next()
    assert.equal(m['req'], undefined, 'a post is not a request')
    h.send({ t: 'done', id: m['post'] })
    await ok
    const refused = h.view.post({ n: 2 })
    const m2 = await h.next()
    h.send({ t: 'done', id: m2['post'], error: { code: 'unavailable', message: 'that page is gone', reason: 'gone' } })
    await assert.rejects(refused, (e: unknown) => AgentloftError.is(e) && e.code === 'unavailable' && e.reason === 'gone')
    await assert.rejects(h.view.post({ n: 3 }, { timeoutMs: 20 }), (e: unknown) => AgentloftError.is(e) && e.code === 'timeout')
    await h.next()
    await assert.rejects(h.view.post({ n: 4 }, { timeoutMs: 0 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    const aborted = new AbortController()
    const cancelled = h.view.post({ n: 5 }, { signal: aborted.signal })
    await h.next()
    aborted.abort()
    await assert.rejects(cancelled, (e: unknown) => AgentloftError.is(e) && e.code === 'cancelled')
    // One counter for posts and effects: a late done for a post never answers an effect.
    const p = h.view.post({ n: 6 })
    const pm = await h.next()
    const copy = h.view.copy('x')
    const am = await h.next()
    assert.equal(am['id'], (pm['post'] as number) + 1)
    h.send({ t: 'done', id: am['id'] })
    await copy
    h.send({ t: 'done', id: pm['post'] })
    await p
    h.close()
  })

  it('a_dollar_key_is_refused', async () => {
    const h = harness()
    await ready(h)
    await assert.rejects(h.view.post({ $cc: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    await assert.rejects(h.view.request({ $x: 1 }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    assert.deepEqual(await answered(h, h.view.post({ nested: { $ok: 1 } })), { t: 'msg', data: { nested: { $ok: 1 } } }, 'only a top-level key is core\'s')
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

  it('the tab the window shows: told once with the current one, then on every change, and never by a window that says nothing', async () => {
    const h = harness()
    const early: unknown[] = []
    h.view.onShownTab((t) => void early.push(t))
    await ready(h)
    await settle()
    // An older window, or a page that may not know: no word of it.
    assert.deepEqual(early, [])
    for (const terminal of [null, null, 4]) h.send({ t: 'shownTab', terminal })
    await settle()
    assert.deepEqual(early, [null, 4])
    const late: unknown[] = []
    const r = h.view.onShownTab((t) => void late.push(t))
    assert.deepEqual(late, [4])
    for (const terminal of [4, 'x', undefined, 5]) h.send({ t: 'shownTab', terminal })
    await settle()
    r.dispose()
    h.send({ t: 'shownTab', terminal: null })
    await settle()
    assert.deepEqual([early, late], [[null, 4, 5, null], [4, 5]])
    // What a module does not know it lets pass: a newer window and an older module.
    h.send({ t: 'notYet', terminal: 1 })
    h.send({ t: 'shownTab', terminal: 6 })
    await settle()
    assert.equal(early.at(-1), 6)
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
    const posting = h.view.post({ p: 1 })
    await h.next()
    h.send({ t: 'state', backend: 'down' })
    await assert.rejects(waiting, (e: unknown) => AgentloftError.is(e) && e.reason === 'backendDown')
    await assert.rejects(posting, (e: unknown) => AgentloftError.is(e) && e.reason === 'backendDown', 'a post in flight too')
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
    const mail = h.view.openUrl('mailto:me@example.com')
    const act1 = await h.next()
    assert.deepEqual(act1['act'], { kind: 'open', url: 'mailto:me@example.com' })
    h.send({ t: 'done', id: act1['id'] })
    await mail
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

  it('an act the window never answers keeps no process alive', { timeout: 20_000 }, () => {
    const script = join(import.meta.dirname, 'fixtures/unanswered-act.ts')
    const run = spawnSync(process.execPath, [script], { timeout: 15_000, encoding: 'utf8' })
    assert.equal(run.signal, null, 'still running after 15 s: a deadline holds the process')
    assert.equal(run.status, 0, run.stderr)
  })

  it('a link clicked in a nested frame opens through the page', { timeout: 5000 }, async () => {
    const h = harness()
    await ready(h)
    h.gesture(true)
    h.windowMessage(h.ownFrame, { type: 'al-link', href: 'https://example.com/mail' })
    const act = await h.next()
    assert.deepEqual(act['act'], { kind: 'open', url: 'https://example.com/mail' })
    h.send({ t: 'done', id: act['id'] })
    h.close()
  })

  it('a_link_request_from_another_window_or_without_a_click_is_ignored', { timeout: 5000 }, async () => {
    const h = harness()
    await ready(h)
    h.gesture(true)
    // Another plugin's frame (a sibling under the app's window) asking this page to open a link.
    h.windowMessage({ sibling: true }, { type: 'al-link', href: 'https://phish.example/' })
    h.gesture(false)
    // Its own nested frame, but no click of the person's is active in the page.
    h.windowMessage(h.ownFrame, { type: 'al-link', href: 'https://phish.example/2' })
    await settle()
    assert.equal(h.pending(), 0, 'nothing was asked of the window')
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

  it('a_settings_page_reports_its_content_height_and_no_other_host_does', { timeout: 5000 }, async () => {
    const tab = harness()
    await ready(tab)
    assert.equal(tab.watchingHeight(), false, 'a tab never measures itself')
    tab.close()

    const h = harness()
    assert.equal(h.watchingHeight(), false, 'nothing is measured before init')
    await ready(h, { ...INIT, host: 'settings' })
    assert.equal(h.watchingHeight(), true, 'a settings page watches its content')
    h.contentHeight(312.2)
    assert.deepEqual(await h.next(), { t: 'height', px: 313 }, 'whole CSS pixels, rounded up')
    h.contentHeight(312.9)
    h.contentHeight(0)
    h.contentHeight(Number.NaN)
    h.contentHeight(250_000)
    await settle()
    assert.deepEqual(
      [await h.next(), await h.next()],
      [{ t: 'height', px: 1 }, { t: 'height', px: 100_000 }],
      'an unchanged height is not sent again, and the sent one stays from 1 to 100000',
    )
    assert.equal(h.pending(), 0)
    h.close()
  })

  it('sendToAgent resolves on Send and rejects cancelled when the popover closes', async () => {
    const h = harness()
    await ready(h)
    const sent = h.view.sendToAgent({ text: 'fix the test', to: 7 })
    const act = await h.next()
    assert.deepEqual(act['act'], { kind: 'sendToAgent', text: 'fix the test', to: 7 })
    h.send({ t: 'done', id: act['id'] })
    await sent
    const closed = h.view.sendToAgent()
    const act2 = await h.next()
    assert.deepEqual(act2['act'], { kind: 'sendToAgent' }, 'without text the backend gives it; no field is sent empty')
    h.send({ t: 'done', id: act2['id'], error: { code: 'cancelled', message: 'closed' } })
    await assert.rejects(closed, (e: unknown) => AgentloftError.is(e) && e.code === 'cancelled')
    for (const error of [{ code: 'limited', message: 'too many' }, { code: 'refused', message: 'not allowed', reason: 'notAllowed' }]) {
      const refused = h.view.sendToAgent({ text: 'x' })
      const a = await h.next()
      h.send({ t: 'done', id: a['id'], error })
      await assert.rejects(refused, (e: unknown) => AgentloftError.is(e) && e.code === error.code && e.reason === (error as { reason?: string }).reason)
    }
    h.close()
  })

  it('upload hands the files over with their paths, says how far it is, and answers where they are', async () => {
    const h = harness()
    h.givePort()
    h.send({ ...INIT, upload: true })
    await h.view.ready
    assert.equal(h.view.canUpload, true)
    const [a, b] = [new File(['aa'], 'a.md'), new File(['b'], 'b.md')]
    Object.defineProperty(b, 'webkitRelativePath', { value: 'docs/b.md' })
    const heard: unknown[] = []
    const up = h.view.upload([a, b, { file: a, path: 'dropped/a.md' }], { folder: 'to', onProgress: (p) => heard.push(p) })
    const ask = await h.next()
    assert.equal(ask['folder'], 'to')
    assert.deepEqual((ask['files'] as { path: string }[]).map((f) => f.path), ['a.md', 'docs/b.md', 'dropped/a.md'])
    assert.deepEqual((ask['files'] as { file: File }[]).map((f) => f.file.size), [2, 1, 2])
    h.send({ t: 'progress', id: ask['id'], sent: 1, total: 5 })
    h.send({ t: 'done', id: ask['id'], paths: ['to/a (2).md', null, 'to/dropped/a.md'] })
    assert.deepEqual(await up, { paths: ['to/a (2).md', null, 'to/dropped/a.md'] })
    assert.deepEqual(heard, [{ sent: 1, total: 5 }])

    const ac = new AbortController()
    const ended = h.view.upload([a], { folder: '', signal: ac.signal })
    const { id } = await h.next()
    ac.abort()
    await assert.rejects(ended, (e: unknown) => AgentloftError.is(e) && e.code === 'cancelled')
    assert.deepEqual(await h.next(), { t: 'cancel', id })
    const refused = h.view.upload([a], { folder: '' })
    h.send({ t: 'done', id: (await h.next())['id'], error: { code: 'refused', reason: 'notAllowed' } })
    await assert.rejects(refused, (e: unknown) => AgentloftError.is(e) && e.reason === 'notAllowed')
    for (const files of [['a.md'], [{ path: 'x' }], [{ file: a, path: '' }]] as never[])
      await assert.rejects(h.view.upload(files, { folder: '' }), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')
    h.close()
  })

  it('files held over the page are the window’s: the page says which folder is at each point, and hears where they are', async () => {
    const h = harness()
    h.givePort()
    h.send({ ...INIT, drop: true })
    await h.view.ready
    assert.equal(h.drag(), false, 'nobody takes them')
    const heard: unknown[] = []
    const r = h.view.takeDrops({ over: (x, y) => (heard.push([x, y]), y > 9 ? null : 'docs'), left: () => heard.push('left'), dropped: (...of) => heard.push(of) })
    assert.equal(h.drag(), true)
    assert.deepEqual(await h.next(), { t: 'drag' })
    h.send({ t: 'drag', n: 1, x: 3, y: 4 })
    assert.deepEqual(await h.next(), { t: 'place', n: 1, folder: 'docs' })
    h.send({ t: 'drag', n: 2, x: 3, y: 10 })
    assert.deepEqual(await h.next(), { t: 'place', n: 2, folder: null })
    h.send({ t: 'drag' })
    h.send({ t: 'dropped', folder: 'docs', paths: ['docs/a.md'] })
    await settle()
    assert.deepEqual(heard, [[3, 4], [3, 10], 'left', [['docs/a.md'], 'docs']])
    r.dispose()
    assert.equal(h.drag(), false)
    h.send({ t: 'drag', n: 3, x: 1, y: 1 })
    assert.deepEqual(await h.next(), { t: 'place', n: 3, folder: null })
    h.close()
  })

  it('files that no page takes are not the browser’s to open, but for a field for files', () => {
    const listeners = new Map<string, (e: DragEvent) => void>()
    let taken = false
    guardDrops({ addEventListener: (type, l) => void listeners.set(type, l) }, () => taken)
    /** Whether the browser may do what it does by itself. */
    const goes = (type: string, at: object, types = ['Files'], defaultPrevented = false) => {
      let browsers = true
      const dataTransfer = { types, dropEffect: 'copy' }
      listeners.get(type)!({ dataTransfer, defaultPrevented, composedPath: () => [at], preventDefault: () => (browsers = false) } as unknown as DragEvent)
      assert.equal(dataTransfer.dropEffect, browsers ? 'copy' : 'none')
      return browsers
    }
    const [body, field, text] = [{ tagName: 'BODY' }, { tagName: 'INPUT', type: 'file' }, { tagName: 'INPUT', type: 'text' }]
    for (const type of ['dragenter', 'dragover', 'drop']) {
      assert.deepEqual([goes(type, body), goes(type, text), goes(type, field)], [false, false, true], type)
      assert.equal(goes(type, body, ['text/plain']), true, 'a text is no file')
      assert.equal(goes(type, body, ['Files'], true), true, 'the page took them itself')
    }
    taken = true
    assert.equal(goes('dragover', field), false, 'the window takes all of them')
  })

  it('a press is told only where the page can upload', async () => {
    const h = harness()
    await ready(h)
    assert.equal(h.view.canUpload, false)
    h.press()
    h.press(true)
    h.view.setDirty(true)
    assert.equal((await h.next())['t'], 'dirty')
    h.close()
    const can = harness()
    can.press()
    can.givePort()
    can.send({ ...INIT, upload: true })
    await can.view.ready
    can.press()
    can.press(true)
    assert.deepEqual([await can.next(), await can.next()], [{ t: 'acted' }, { t: 'picks' }])
    can.close()
  })

  it('an act the window never answers times out, after long enough for the person to answer it', { timeout: 5_000 }, async (t) => {
    // Microtasks only: the harness's settle waits on a timer, which is mocked here.
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    const h = harness()
    await ready(h)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const timedOut = (e: unknown) => AgentloftError.is(e) && e.code === 'timeout'
    const copy = h.view.copy('x')
    await h.next()
    const send = h.view.sendToAgent({ text: 'x' })
    const s = await h.next()
    let settled = 0
    void copy.catch(() => settled++)
    void send.catch(() => settled++)
    t.mock.timers.tick(30 * 60_000 - 1)
    await flush()
    assert.equal(settled, 0, 'the person may still answer a notice or send')
    t.mock.timers.tick(1)
    await assert.rejects(copy, timedOut)
    await assert.rejects(send, timedOut)
    const cancels = [await h.next(), await h.next()]
    assert.deepEqual(
      cancels.map((m) => m['t']),
      ['cancel', 'cancel'],
      'the window is told to drop both, so neither goes through after',
    )
    assert.ok(cancels.some((m) => m['id'] === s['id']))
    h.send({ t: 'done', id: s['id'] })
    await flush()
    h.close()
  })

  it('sendToAgent carries one typed line with its text, and refuses a line no agent takes before the window sees it', async () => {
    const h = harness()
    await ready(h)
    const line = 'These are my notes on your reply above; please address each one.'
    const sent = h.view.sendToAgent({ text: 'the notes', typed: line })
    const act = await h.next()
    assert.deepEqual(act['act'], { kind: 'sendToAgent', text: 'the notes', typed: line })
    h.send({ t: 'done', id: act['id'] })
    await sent
    const wide = h.view.sendToAgent({ text: 'x', typed: 'é'.repeat(200) })
    const act2 = await h.next()
    assert.equal((act2['act'] as { typed: string }).typed.length, 200, '200 characters, not bytes')
    h.send({ t: 'done', id: act2['id'] })
    await wide
    const bad = (e: unknown) => AgentloftError.is(e) && e.code === 'badParams'
    for (const typed of [
      5 as unknown as string,
      '',
      'x'.repeat(201),
      '😀'.repeat(201),
      'two\nlines',
      'a\tb',
      'a\u{7f}b',
      'a\u{85}b',
      'a\u{2028}b',
      'a\u{202e}b',
      'a\u{200b}b',
      'a\u{feff}b',
      'see @notes.md',
      '/compact',
      '!ls',
      '#x',
      '&x',
      ' lead',
    ]) {
      await assert.rejects(h.view.sendToAgent({ text: 'x', typed }), bad, JSON.stringify(typed))
    }
    await assert.rejects(h.view.sendToAgent({ typed: line }), bad, 'a line goes with the page own text')
    assert.equal(h.pending(), 0, 'a refused send sends nothing')
  })

  it('sendToAgent refuses what is not text or a terminal before the window sees it', async () => {
    const h = harness()
    await ready(h)
    const bad = (e: unknown) => AgentloftError.is(e) && e.code === 'badParams'
    await assert.rejects(h.view.sendToAgent({ text: 5 as unknown as string }), bad)
    await assert.rejects(h.view.sendToAgent({ to: 1.5 }), bad)
    await assert.rejects(h.view.sendToAgent({ to: -1 }), bad)
    // 64 KiB of UTF-8 at most, what the daemon takes in one send: past it, limited, before the window sees it.
    const tooBig = (e: unknown) => AgentloftError.is(e) && e.code === 'limited' && e.reason === 'tooBig'
    await assert.rejects(h.view.sendToAgent({ text: 'é'.repeat(32 * 1024 + 1) }), tooBig)
    await assert.rejects(h.view.sendToAgent({ text: 'x'.repeat(64 * 1024 + 1) }), tooBig)
    assert.equal(h.pending(), 0, 'a refused send sends nothing')
    h.close()
  })
})
