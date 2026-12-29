// The backend's ctx over a fake runtime core: shapes of calls, the cause, refusals, watches, and release at stop.
// The real core (deno-host/src/rpc.ts) carries the cause the same way; its own tests run it against the daemon.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createContext } from '../../../deno-host/src/ctx/index.ts'
import { AgentloftError } from '../../src/plugin/errors.ts'
import type { FileEvent, StoreEvent } from '../../src/plugin/ctx.ts'
import type { ViewInstance } from '../../src/plugin/handles.ts'
import type { From, PluginId, ProjectId } from '../../src/plugin/from.ts'
import type { Json } from '../../src/plugin/handles.ts'
import { FakeRpc, GUEST, OWNER } from './fake-rpc.ts'

const T = { timeout: 5000 }
const INFO = {
  plugin: { id: 'dev.example.notes' as PluginId, version: '1.2.0', dataDir: '/tmp/x' },
  project: { id: 'p1' as ProjectId, name: 'one', folder: '/w/one' },
  commands: ['notes'],
}

function setup() {
  const rpc = new FakeRpc()
  const { ctx, release } = createContext(rpc, INFO)
  return { rpc, ctx, release }
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

async function rejectsWith(p: Promise<unknown> | (() => unknown), code: string, reason?: string) {
  await assert.rejects(async () => (typeof p === 'function' ? await p() : await p), (e: unknown) => {
    assert.ok(AgentloftError.is(e), `not an AgentloftError: ${String(e)}`)
    assert.equal(e.code, code)
    if (reason !== undefined) assert.equal(e.reason, reason)
    return true
  })
}

describe('ctx', () => {
  it('a_call_inside_a_handler_carries_its_cause', T, async () => {
    const { rpc, ctx } = setup()
    let done!: () => void
    const finished = new Promise<void>((r) => (done = r))
    let leftBehind!: () => void
    let laterOrigin: unknown = 'unset'
    const after = new Promise<void>((r) => (leftBehind = r))
    ctx.actions.on('save', async () => {
      await ctx.storage.app.get('after-await')
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          void ctx.secrets.get('in-a-timer').then(() =>
            Promise.resolve()
              .then(() => ctx.settings.get())
              .then(() => resolve()),
          )
        }, 1),
      )
      // Work the handler leaves behind: it runs after the answer, so it acts as the plugin itself.
      setTimeout(() => {
        laterOrigin = ctx.origin()
        void ctx.notify('later').then(leftBehind)
      }, 20)
      done()
    })
    const call = rpc.invoke('action', { action: 'save', target: { project: 'p1' } })
    await call.reply
    await finished
    await after
    await ctx.projects.list() // the plugin's own work, outside any handler
    const byMethod = (m: string) => rpc.of(m)[0]!
    assert.equal(byMethod('host.storage.get').for, call.id, 'across an await')
    assert.equal(byMethod('host.secrets.get').for, call.id, 'in a timer while the handler runs')
    assert.equal(byMethod('host.settings.get').for, call.id, 'down a promise chain')
    assert.equal(rpc.calls.at(-2)!.for, undefined, 'a timer that fires after the handler answered: no cause')
    assert.equal(laterOrigin, null, 'and there origin() is the plugin itself')
    assert.equal(byMethod('host.projects.list').for, undefined, 'outside a handler: no cause')
    assert.equal(ctx.origin(), null)
  })

  it('a_guests_call_ends_with_its_handler_and_an_aborted_one_is_cancelled', T, async () => {
    const { rpc, ctx } = setup()
    let leftBehind!: Promise<unknown>
    let laterOrigin: unknown = 'unset'
    const fired = new Promise<void>((r) =>
      ctx.actions.on('peek', () => {
        setTimeout(() => {
          laterOrigin = ctx.origin()
          leftBehind = ctx.storage.app.get('after')
          r()
        }, 5)
      }),
    )
    await rpc.invoke('action', { action: 'peek', target: { project: 'p1' } }, GUEST).reply
    await fired
    await rejectsWith(leftBehind, 'cancelled', 'callEnded')
    assert.equal(rpc.of('host.storage.get').length, 0, 'refused here: the daemon is never asked')
    assert.equal(laterOrigin, null)

    // Another plugin's service call made for a guest ends the same way.
    const forGuest = { principal: { kind: 'plugin', plugin: 'dev.example.other' }, guest: 'read', client: 9 } as never
    let viaService!: Promise<unknown>
    const fired2 = new Promise<void>((r) =>
      ctx.actions.on('peek2', () => {
        setTimeout(() => {
          viaService = ctx.storage.app.get('after2')
          r()
        }, 5)
      }),
    )
    await rpc.invoke('action', { action: 'peek2', target: { project: 'p1' } }, forGuest).reply
    await fired2
    await rejectsWith(viaService, 'cancelled', 'callEnded')

    // Aborted while it runs: its further calls are cancelled here too.
    let afterAbort!: Promise<unknown>
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    ctx.actions.on('slow', async () => {
      await gate
      afterAbort = ctx.storage.app.get('late')
    })
    const slow = rpc.invoke('action', { action: 'slow', target: { project: 'p1' } }, OWNER)
    slow.abort()
    open()
    await slow.reply.catch(() => {})
    await rejectsWith(afterAbort, 'cancelled')
    assert.equal(rpc.of('host.storage.get').length, 0)
  })

  it('a_listed_view_hears_its_close', T, async () => {
    const { rpc, ctx } = setup()
    const sub = rpc.sub()
    rpc.answer('host.views.list', { placements: [{ placement: 42, view: 'board', host: 'tab', sub }] })
    const [v] = await ctx.views.list()
    rpc.signal(sub, { closed: { how: 'person' } })
    assert.deepEqual(await v!.closed, { how: 'person' })
  })

  it('a_refused_open_gives_no_handle', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.views.open', () => {
      throw { code: 'limited', message: '3 overlays are open', reason: 'overlays' }
    })
    await rejectsWith(ctx.views.open({ view: 'board', host: 'overlay' }), 'limited', 'overlays')
    assert.equal(rpc.listening, 0, 'no subscription was made for a handle')
    await rejectsWith(() => ctx.views.open({ view: 'board', host: 'window' as never }), 'badParams')
    assert.equal(rpc.of('host.views.open').length, 1, 'a bad host is refused before the daemon is asked')
  })

  it('a handle settles from its signal', T, async () => {
    const { rpc, ctx } = setup()
    const sub = rpc.sub()
    rpc.answer('host.views.open', { placement: 41, sub })
    const v = await ctx.views.open({ view: 'board', host: 'tab', key: 'main', sendTo: { terminal: 7 as never } })
    assert.deepEqual(rpc.of('host.views.open')[0]!.params['sendTo'], { terminal: 7 }, 'the send default as given')
    assert.equal(v.placement, 41)
    assert.equal(v.project, 'p1')
    assert.equal(v.key, 'main')
    assert.equal(rpc.of('host.views.open')[0]!.params['project'], 'p1', "a project-scoped plugin's own project")
    await v.setBadge(3)
    await v.setMeta(null)
    assert.deepEqual(rpc.of('host.views.set')[0]!.params, { placement: 41, badge: '3' }, 'a badge is text on the wire')
    assert.deepEqual(rpc.of('host.views.set')[1]!.params, { placement: 41, meta: '' }, 'null clears')
    await v.setSendTo({ newTab: { agent: 'qa', model: 'm' } })
    await v.setSendTo(null)
    assert.deepEqual(rpc.of('host.views.set')[2]!.params, { placement: 41, sendTo: { newTab: { agent: 'qa', model: 'm' } } })
    assert.deepEqual(rpc.of('host.views.set')[3]!.params, { placement: 41, sendTo: null }, 'null clears the send default')
    rpc.signal(sub, { closed: { how: 'person' } })
    assert.deepEqual(await v.closed, { how: 'person' })

    const tsub = rpc.sub()
    rpc.answer('host.terminals.open', { terminal: 5, sub: tsub })
    const t = await ctx.terminals.open({ launch: { argv: ['make'] }, cwd: { path: 'src' } })
    assert.deepEqual(rpc.of('host.terminals.open')[0]!.params['cwd'], { root: { kind: 'project', project: 'p1' }, path: 'src' })
    assert.deepEqual(rpc.of('host.terminals.open')[0]!.params['launch'], { kind: 'command', argv: ['make'] })
    rpc.signal(tsub, { ended: { code: 2 } })
    assert.deepEqual(await t.ended, { code: 2 })
  })

  it('a_terminal_closed_before_its_program_ended_settles_ended', T, async () => {
    const { rpc, ctx } = setup()
    const tsub = rpc.sub()
    rpc.answer('host.terminals.open', { terminal: 6, sub: tsub })
    const t = await ctx.terminals.open({ launch: 'shell' })
    // The daemon's outcome when the tab goes while its program still runs: no `ended` comes first.
    rpc.signal(tsub, { closed: { how: 'closed' } })
    assert.deepEqual(await t.ended, { code: null })
  })

  it('watch_first_signal: a snapshot, then changes; files start ready, then the SDK lists', T, async () => {
    const { rpc, ctx } = setup()
    const sub = rpc.sub()
    rpc.answer('host.storage.watch', { sub })
    rpc.signal(sub, { snapshot: { keys: [{ key: 'a', revision: 'r1' }] } }) // before the listener: held
    const seen: StoreEvent[] = []
    await ctx.storage.project().watch((e) => seen.push(e), { prefix: 'a' })
    rpc.signal(sub, { change: { key: 'a', revision: 'r2' } })
    rpc.signal(sub, { change: { key: 'b' } })
    assert.deepEqual(seen, [
      { kind: 'snapshot', keys: [{ key: 'a', revision: 'r1' }] },
      { kind: 'change', key: 'a', revision: 'r2' },
      { kind: 'change', key: 'b' },
    ])
    assert.deepEqual(rpc.of('host.storage.watch')[0]!.params, { store: { scope: 'project', project: 'p1' }, prefix: 'a' })

    const fsub = rpc.sub()
    rpc.answer('host.files.watch', { sub: fsub })
    let page = 0
    rpc.answer('host.files.list', () =>
      page++ === 0
        ? { entries: [{ name: 'a.md', kind: 'file', size: 1, mtime: 't' }], next: 'a.md' }
        : { entries: [{ name: 'b.md', kind: 'file', size: 2, mtime: 't' }] },
    )
    const events: FileEvent[] = []
    await ctx.files.watch('docs', (e) => events.push(e))
    rpc.signal(fsub, { ready: true })
    rpc.signal(fsub, { change: { name: 'c.md', entry: { name: 'c.md', kind: 'file', size: 3, mtime: 't' } } })
    await tick()
    await tick()
    assert.equal(events[0]!.kind, 'snapshot', 'the first event is the snapshot, even when a change came first')
    assert.deepEqual(events[0], { kind: 'snapshot', entries: [{ name: 'a.md', kind: 'file', size: 1, mtime: 't' }, { name: 'b.md', kind: 'file', size: 2, mtime: 't' }] })
    assert.equal(events[1]!.kind, 'change')
    // Dropped changes: the folder is listed again and a fresh snapshot replaces the old one.
    page = 1
    rpc.signal(fsub, { overflow: true })
    await tick()
    await tick()
    assert.deepEqual(events.at(-1), { kind: 'snapshot', entries: [{ name: 'b.md', kind: 'file', size: 2, mtime: 't' }] })
    events.splice(2)
    const unwatched = rpc.of('host.unwatch').length
    rpc.signal(fsub, { gone: true })
    rpc.signal(fsub, { change: { name: 'late.md' } })
    assert.equal(events.at(-1)!.kind, 'gone', 'a removed folder ends the watch with gone')
    assert.equal(events.length, 3, 'nothing after gone')
    await tick()
    assert.equal(rpc.of('host.unwatch').length, unwatched, 'the daemon ended it: no unwatch is sent')

    const psub = rpc.sub()
    rpc.answer('host.projects.watch', { sub: psub })
    const lists: unknown[] = []
    await ctx.projects.watch((p) => lists.push(p))
    rpc.signal(psub, { snapshot: [{ id: 'p1', name: 'one', open: true, shown: true }] })
    assert.equal(lists.length, 1)
  })

  it('nothing_outlives_deactivate', T, async () => {
    const { rpc, ctx, release } = setup()
    ctx.actions.on('save', () => {})
    ctx.commands.register('notes', () => ({ stdout: 'ok' }))
    ctx.services.on('editor', () => {})
    await ctx.timers.every('sync', 60, () => {})
    rpc.answer('host.hold', { hold: 3 })
    await ctx.lifecycle.hold('syncing')
    await ctx.storage.app.watch(() => {})
    const vsub = rpc.sub()
    rpc.answer('host.views.open', { placement: 1, sub: vsub })
    const v = await ctx.views.open({ view: 'board', host: 'tab' })
    rpc.answer('host.processes.spawn', { child: 4, stdout: 1, stderr: 2, sub: rpc.sub() })
    const child = await ctx.processes.spawn(['git', 'status'])
    assert.ok(rpc.listening > 0)
    const before = rpc.calls.length

    release()

    assert.equal(rpc.listening, 0, 'every subscription ended')
    assert.deepEqual(rpc.handling, [], 'every plugin.call handler is gone')
    assert.deepEqual(await v.closed, { how: 'stopped' })
    assert.deepEqual(await child.status, { code: null, signal: null })
    await tick()
    assert.equal(rpc.calls.length, before, 'nothing is sent at stop: the daemon ends its side with the host')
    await rejectsWith(ctx.storage.app.get('k'), 'cancelled', 'stopping')
  })

  it('the_new_handlers', T, async () => {
    const { rpc, ctx } = setup()
    const heard: unknown[] = []
    ctx.services.on('editor', (event, data, from) => void heard.push([event, data, from.principal.kind]))
    await rpc.invoke('serviceEvent', { name: 'editor', event: 'saved', data: { path: 'a' } }).reply
    assert.deepEqual(heard, [['saved', { path: 'a' }, 'owner']])

    await ctx.timers.every('fast', 30, () => {}) // the floor is the daemon's: the SDK passes it on
    assert.deepEqual(rpc.of('host.timers.every')[0]!.params, { name: 'fast', seconds: 30 })
    await rejectsWith(ctx.timers.every('half', 1.5, () => {}), 'badParams')
    const fired: string[] = []
    await ctx.timers.every('sync', 300, (name) => void fired.push(name))
    assert.deepEqual(rpc.of('host.timers.every')[1]!.params, { name: 'sync', seconds: 300 })
    await rpc.invoke('timer', { name: 'sync' }).reply
    await ctx.timers.every('sync', 600, (name) => void fired.push(`again ${name}`)) // the same name replaces the last
    await rpc.invoke('timer', { name: 'sync' }).reply
    assert.deepEqual(fired, ['sync', 'again sync'])

    await ctx.notify('saved', { level: 'info' })
    assert.deepEqual(rpc.of('host.notify')[0]!.params, { text: 'saved', level: 'info' })

    ctx.commands.register('notes', (call) => ({ stdout: `hi ${call.argv.join(' ')}`, code: 0 }))
    const r = await rpc.invoke('command', { run: 1, name: 'notes', argv: ['a', 'b'], cwd: '/w' }).reply
    assert.deepEqual(r, { stdout: btoa('hi a b'), stderr: '', code: 0 })
    assert.throws(() => ctx.commands.register('other', () => ({})), (e: unknown) => AgentloftError.is(e) && e.code === 'badParams')

    ctx.services.provide<{ open(args: { path: string }): null }>('editor', {
      open: (args, from) => {
        heard.push(['open', args.path, from.principal.kind])
        return null
      },
    })
    assert.equal(await rpc.invoke('service', { name: 'editor', method: 'open', args: { path: 'x' } }, GUEST).reply, null)
    await rejectsWith(rpc.invoke('service', { name: 'editor', method: 'toString', args: {} }).reply, 'badParams')
    const editor = ctx.services.use<{ open(args: { path: string }): null }>('editor')
    assert.equal(await Promise.resolve(editor) === editor, true, 'a service client is not thenable')
    rpc.answer('host.services.call', { result: null })
    assert.equal(await editor.open({ path: 'y' }), null)
    assert.deepEqual(rpc.of('host.services.call')[0]!.params, { name: 'editor', method: 'open', args: { path: 'y' }, project: 'p1' })
  })

  it('services: a call names its provider and hands the click on, and the provider sees whose window it was', T, async () => {
    const { rpc, ctx } = setup()
    const mail = 'dev.example.mail' as PluginId
    const source = ctx.services.use('inbox-source', { to: mail })
    rpc.answer('host.services.call', { result: null })
    await source.signIn!({}, { hand: true })
    const sent = { name: 'inbox-source', method: 'signIn', args: {}, project: 'p1', to: mail, hand: true }
    assert.deepEqual(rpc.of('host.services.call')[0]!.params, sent)
    await rejectsWith(source.signIn!({}, { hand: 'yes' as unknown as boolean }), 'badParams')
    await rejectsWith(async () => ctx.services.use('inbox-source', { to: '' as PluginId }), 'badParams')
    assert.equal(rpc.of('host.services.call').length, 1, 'nothing was sent for either')

    let from: From | undefined
    ctx.services.provide('inbox-source', { signIn: (_args: Json, f: From) => ((from = f), null) })
    const handed = { principal: { kind: 'plugin', plugin: 'dev.example.inbox' }, project: 'p1', handed: 7 } as const
    await rpc.invoke('service', { name: 'inbox-source', method: 'signIn', args: {} }, handed).reply
    assert.deepEqual([from?.handed, from?.client, from?.principal.kind], [7, undefined, 'plugin'])
  })

  it('the_daemons_own_calls_come_without_from', T, async () => {
    const { rpc, ctx } = setup()
    const fired: string[] = []
    await ctx.timers.every('sync', 300, (name) => void fired.push(name))
    await rpc.invoke('timer', { name: 'sync' }, null).reply
    assert.deepEqual(fired, ['sync'], 'a timer is the daemon calling on its own')

    let ran = false
    ctx.actions.on('go', () => void (ran = true))
    await rejectsWith(rpc.invoke('action', { action: 'go' }, null).reply, 'failed')
    ctx.services.provide<{ open(args: { path: string }): null }>('editor', { open: () => ((ran = true), null) })
    await rejectsWith(rpc.invoke('service', { name: 'editor', method: 'open', args: { path: 'x' } }, null).reply, 'failed')
    assert.equal(ran, false, 'a call made for someone never reaches the plugin without its From')
  })

  it('views: instances, messages, requests and posts', T, async () => {
    const { rpc, ctx } = setup()
    await rpc.invoke('view.connect', { instance: 11, placement: 1, view: 'board', host: 'tab' }).reply
    await rpc.invoke('view.connect', { instance: 12, placement: 1, view: 'board', host: 'tab' }, GUEST).reply
    ctx.views.onMessage('board', async (message, instance) => {
      if ((message as { q?: string }).q === 'who') return instance.from.principal.kind
      await instance.post({ echo: message })
    })
    assert.equal(await rpc.invoke('view.message', { instance: 12, data: { q: 'who' }, req: 5 }).reply, null)
    assert.deepEqual(rpc.of('host.views.post')[0]!.params, { placement: 1, instance: 12, data: 'guest', re: 5 }, "a request's answer is a post with re")
    assert.equal(await rpc.invoke('view.message', { instance: 11, data: 'hi' }).reply, null)
    assert.deepEqual(rpc.of('host.views.post')[1]!.params, { placement: 1, instance: 11, data: { echo: 'hi' } })
    await rpc.invoke('view.disconnect', { instance: 12 }).reply

    let inst!: Parameters<Parameters<typeof ctx.views.onMessage>[1]>[1]
    ctx.views.onMessage('other', (_m, i) => void (inst = i))
    await rpc.invoke('view.connect', { instance: 13, placement: 2, view: 'other', host: 'zone' }).reply
    await rpc.invoke('view.message', { instance: 13, data: 1 }).reply
    await rejectsWith(inst.post({ $core: 1 }), 'badParams')
    await rejectsWith(inst.post('x'.repeat(1024 * 1024 + 1)), 'limited')

    ctx.views.onMessage('failing', () => {
      throw new AgentloftError('refused', 'not for guests', { reason: 'guest' })
    })
    await rpc.invoke('view.connect', { instance: 14, placement: 3, view: 'failing', host: 'tab' }).reply
    await rpc.invoke('view.message', { instance: 14, data: 1, req: 9 }).reply
    assert.deepEqual(rpc.of('host.views.post').at(-1)!.params, {
      placement: 3,
      instance: 14,
      data: null,
      error: { code: 'refused', message: 'not for guests', reason: 'guest' },
      re: 9,
    }, "a request's error goes back to the page")
  })


  it('views.watch is the daemon list: who, shown, and a post to one page', T, async () => {
    const { rpc, ctx } = setup()
    const vsub = rpc.sub()
    rpc.answer('host.views.watch', { sub: vsub })
    const lists: (readonly ViewInstance[])[] = []
    await ctx.views.watch('board', (all) => void lists.push(all))
    assert.deepEqual(rpc.of('host.views.watch')[0]!.params, { view: 'board' })
    rpc.signal(vsub, {
      snapshot: [
        { placement: 1, instance: 11, view: 'board', from: OWNER, shown: true },
        { placement: 1, instance: 12, view: 'board', from: GUEST, shown: false },
      ],
    })
    assert.equal(lists.length, 1, 'the snapshot first')
    const [a, b] = lists[0]!
    assert.deepEqual([a!.instance, a!.placement, a!.view, a!.from.principal.kind, a!.shown], [11, 1, 'board', 'owner', true])
    assert.deepEqual([b!.instance, b!.from.principal.kind, b!.shown], [12, 'guest', false])
    assert.equal('host' in a!, false, 'where a page sits is its placement\'s (ViewHandle.host): it moves')
    await b!.post({ hi: 1 })
    assert.deepEqual(rpc.of('host.views.post').at(-1)!.params, { placement: 1, instance: 12, data: { hi: 1 } })
    await rejectsWith(b!.post({ $x: 1 }), 'badParams')
    rpc.signal(vsub, { snapshot: [] })
    assert.deepEqual(lists.map((l) => l.length), [2, 0], 'the whole list again on each change')
  })
  it('services and files read the answer, not the envelope', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.services.available', { provider: { plugin: 'dev.example.viewer', name: 'Viewer', version: '1.0' } })
    assert.deepEqual(await ctx.services.available('file-opener'), { plugin: 'dev.example.viewer', name: 'Viewer', version: '1.0' })
    rpc.answer('host.services.available', { provider: null })
    assert.equal(await ctx.services.available('file-opener'), null)
    rpc.answer('host.files.stat', { stat: null })
    assert.equal(await ctx.files.stat('nope'), null)
    rpc.answer('host.files.stat', { stat: { kind: 'file', size: 1, mtime: 't', revision: 'r' } })
    assert.deepEqual(await ctx.files.stat('a'), { kind: 'file', size: 1, mtime: 't', revision: 'r' })
    await ctx.actions.update('save', { badge: 2, busy: true })
    assert.deepEqual(rpc.of('host.actions.update')[0]!.params, { action: 'save', state: { busy: true, badge: '2' } })
  })

  it('rooms reach the daemon by the room, and members come from the list', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.rooms.create', { room: 3 })
    const room = await ctx.rooms.create({ title: 'Retries' })
    assert.equal(room, 3)
    const member = { terminal: 7, name: 'lead', coordinator: true, unread: 2, auto: true, wait: 'told' }
    const info = { id: 3, project: 'p', title: 'Retries', plugin: 'x', paused: 'limit', ended: false, members: [member], last: 4, docs: 0 }
    rpc.answer('host.rooms.list', { rooms: [info] })
    const seen = { terminal: 7, name: 'lead', coordinator: true, unread: 2 }
    assert.deepEqual(await ctx.rooms.list(), [{ id: 3, project: 'p', title: 'Retries', paused: true, ended: false, members: [seen] }])
    assert.deepEqual(await ctx.rooms.members(room), [seen])
    await rejectsWith(ctx.rooms.members(9 as typeof room), 'badParams')
    rpc.answer('host.rooms.invite', { invite: 'abc' })
    assert.deepEqual(await ctx.rooms.invite(room, { name: 'lead', coordinator: true }), { invite: 'abc', command: 'aloft room join abc' })
    rpc.answer('host.rooms.doc', { text: 'plan' })
    assert.equal(await ctx.rooms.docs(room).get('shared/plan.md'), 'plan')
    assert.deepEqual(rpc.of('host.rooms.doc')[0]!.params, { room: 3, path: 'shared/plan.md' })
    await rejectsWith(ctx.rooms.send(room, 'all', 5 as unknown as string), 'badParams')
    rpc.answer('host.rooms.remove', { closed: true })
    assert.deepEqual(await ctx.rooms.remove(room, 'bob', { close: true }), { closed: true })
    assert.deepEqual(rpc.of('host.rooms.remove')[0]!.params, { room: 3, name: 'bob', close: true })
    rpc.answer('host.rooms.open', { terminal: 9, sub: 1 })
    await ctx.rooms.open(room, { agent: 'claude', name: 'bob', cwd: 'trees/bob', mode: 'code' })
    const { cwd, mode } = rpc.of('host.rooms.open')[0]!.params as { cwd: string; mode: string }
    assert.deepEqual([cwd, mode], ['trees/bob', 'code'])
  })

  it('errors and deadlines', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.storage.get', () => {
      throw { code: 'quotaGone', message: 'new code' }
    })
    await rejectsWith(ctx.storage.app.get('k'), 'failed', 'quotaGone')
    await rejectsWith(ctx.projects.list({ timeoutMs: 60_001 }), 'badParams')
    await ctx.projects.list({ timeoutMs: 60_000 })
    const provider = { authUrl: 'https://a.example/auth', tokenUrl: 'https://a.example/token', clientId: 'c', scopes: [] }
    rpc.answer('host.oauth.authorize', { grant: 'g', accessToken: 't', expiresAt: 'x', grantedScopes: [] })
    await ctx.oauth.authorize(provider, { timeoutMs: 5 * 60_000 })
    assert.equal(rpc.of('host.oauth.authorize')[0]!.timeoutMs, 300_000, 'oauth.authorize may wait up to 5 min')
    // A plain-http provider is the daemon's to refuse, not the SDK's.
    const ac = new AbortController()
    ac.abort()
    await rejectsWith(ctx.projects.list({ signal: ac.signal }), 'cancelled')
    await rejectsWith(ctx.links.open('https://example.com/'), 'badParams') // no window outside a click
    ctx.actions.on('open', async () => {
      await ctx.links.open('https://example.com/')
    })
    await rpc.invoke('action', { action: 'open', target: { project: 'p1' } }, OWNER).reply
    assert.deepEqual(rpc.of('host.links.open')[0]!.params, { url: 'https://example.com/', client: 7 })
  })

  it('files: the calls for a click name its window, and trash waits for a person', T, async () => {
    const { rpc, ctx } = setup()
    await rejectsWith(ctx.files.open('a.md'), 'badParams') // no window outside a click
    await rejectsWith(ctx.files.trash('a.md'), 'badParams')
    await rejectsWith(ctx.transfers.offer('a.md'), 'badParams')
    rpc.answer('host.files.trash', { trashed: false })
    ctx.actions.on('go', async () => {
      await ctx.files.open('src/a.md', { line: 3, keep: true, place: 'overlay' })
      await ctx.files.openWith('src/a.md')
      await ctx.files.reveal('src')
      await ctx.transfers.offer('src')
      await ctx.files.showTypes()
      assert.equal(await ctx.files.trash('src', { timeoutMs: 5 * 60_000 }), false)
    })
    await rpc.invoke('action', { action: 'go', target: { project: 'p1' } }, OWNER).reply
    const here = { client: 7, project: 'p1' }
    assert.deepEqual(rpc.of('host.files.open')[0]!.params, { ...here, path: 'src/a.md', line: 3, keep: true, place: 'overlay' })
    assert.deepEqual(rpc.of('host.files.openWith')[0]!.params, { ...here, path: 'src/a.md' })
    assert.deepEqual(rpc.of('host.files.reveal')[0]!.params, { ...here, path: 'src' })
    assert.deepEqual(rpc.of('host.transfers.offer')[0]!.params, { ...here, path: 'src' })
    assert.deepEqual(rpc.of('host.files.showTypes')[0]!.params, { client: 7 })
    const root = { kind: 'project', project: 'p1' }
    assert.deepEqual(rpc.of('host.files.trash')[0]!.params, { root, path: 'src', client: 7 })
    assert.equal(rpc.of('host.files.trash')[0]!.timeoutMs, 300_000)
  })

  it('files: search, a new folder, and what git ignores', T, async () => {
    const { rpc, ctx } = setup()
    const root = { kind: 'project', project: 'p1' }
    const found = { files: [{ path: 'src/a.md', kind: 'file' }], more: true }
    rpc.answer('host.files.search', found)
    assert.deepEqual(await ctx.files.search('a src', { ignored: true, limit: 20 }), found)
    assert.deepEqual(rpc.of('host.files.search')[0]!.params, { root, words: 'a src', limit: 20, ignored: true })
    await ctx.files.makeFolder('new')
    assert.deepEqual(rpc.of('host.files.makeFolder')[0]!.params, { root, path: 'new' })
    rpc.answer('host.files.list', { entries: [] })
    await ctx.files.list('', { ignored: true })
    assert.equal(rpc.of('host.files.list')[0]!.params['ignored'], true)
  })

  it('a piped stdin is a stream the host opens and names in the spawn', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.processes.spawn', (p: Record<string, unknown>) => ({ child: 4, stdout: 1, stderr: 2, sub: rpc.sub(), got: p['stdin'] }))
    const child = await ctx.processes.spawn(['cat'], { stdin: 'pipe' })
    const id = rpc.of('host.processes.spawn')[0]!.params['stdin']
    assert.equal(typeof id, 'number')
    const w = child.stdin!.getWriter()
    await w.write(new Uint8Array([1, 2]))
    assert.equal(rpc.written.get(id as number)!.length, 1, 'what the plugin writes goes to the stream it named')
    const plain = await ctx.processes.spawn(['ls'])
    assert.equal(plain.stdin, null)
    assert.equal('stdin' in rpc.of('host.processes.spawn')[1]!.params, false, 'no stdin: none named')
    rpc.answer('host.processes.spawn', () => {
      throw { code: 'refused', message: 'not in run' }
    })
    await rejectsWith(ctx.processes.spawn(['rm'], { stdin: 'pipe' }), 'refused')
  })

  it('bytes: inline when small, a stream when large; caps refuse', T, async () => {
    const { rpc, ctx } = setup()
    rpc.answer('host.files.read', { revision: 'r', size: 3, bytes: btoa('abc') })
    assert.equal(new TextDecoder().decode((await ctx.files.read('a.txt')).bytes), 'abc')
    rpc.readable.set(77, [new Uint8Array(10), new Uint8Array(10)])
    rpc.answer('host.files.read', { revision: 'r', size: 20, stream: 77 })
    assert.equal((await ctx.files.read('big.bin')).bytes.length, 20)
    rpc.readable.set(78, [new Uint8Array(10), new Uint8Array(10)])
    rpc.answer('host.files.read', { revision: 'r', size: 20, stream: 78 })
    await rejectsWith(ctx.files.read('big.bin', { maxBytes: 15 }), 'limited', 'tooBig')
    await ctx.files.write('b.txt', 'hi', { root: { setting: 'notes' }, ifRevision: null })
    assert.deepEqual(rpc.of('host.files.write')[0]!.params, {
      root: { kind: 'setting', key: 'notes', project: 'p1' },
      path: 'b.txt',
      bytes: btoa('hi'),
      ifRevision: null,
    })
    await ctx.files.write('c.bin', new Uint8Array(1024 * 1024 + 1))
    const big = rpc.of('host.files.write')[1]!.params
    assert.equal(typeof big['stream'], 'number')
    rpc.answer('host.blobs.put', { id: 'b1', type: 'image/png', size: 4 })
    await ctx.blobs.put(new Uint8Array([1, 2, 3, 4]), { type: 'image/png' })
    await tick()
    const sent = [...rpc.written.values()].at(-1)!
    assert.equal(sent.reduce((n, c) => n + c.length, 0), 4)
  })
})
