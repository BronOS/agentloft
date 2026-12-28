// The backend against a fake ctx: what it asks of the host, and what the pages hear. From the plugin's folder, with the
// pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read=.,../../sdk deno-test/

import { AgentloftError } from 'agentloft:plugin'
import plugin from '../backend/main.ts'

function equal(got: unknown, want: unknown, what = '') {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)]
  if (a !== b) throw new Error(`${what}: ${a} is not ${b}`)
}
const wait = (ms: number) => new Promise((go) => setTimeout(go, ms))

// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Handler = (...args: any[]) => any

async function rig(files: Record<string, Handler> = {}, kept: Record<string, unknown> = {}) {
  const asked: unknown[][] = []
  const heard: Record<string, unknown>[] = []
  const on: Record<string, Handler> = {}
  const reg = { dispose() {} }
  const note = (name: string, answer?: unknown) => (...args: unknown[]) => {
    asked.push([name, ...args])
    return Promise.resolve(answer)
  }
  const ctx = {
    project: { id: 'p1', name: 'shop', folder: '/work/shop' },
    log: { warn() {} },
    storage: {
      project: () => ({
        get: (k: string) => Promise.resolve(k in kept ? { value: kept[k], revision: '1' } : null),
        set: (k: string, v: unknown) => Promise.resolve(void (kept[k] = v)),
      }),
    },
    files: {
      list: () => Promise.resolve({ entries: [{ name: 'a.md', kind: 'file' }, { name: 'out', kind: 'dir', ignored: true }] }),
      watch: () => Promise.resolve(reg),
      search: note('search', { files: [], more: false }),
      open: note('open'),
      openWith: note('openWith'),
      reveal: note('reveal'),
      trash: note('trash', true),
      makeFolder: note('makeFolder'),
      write: note('write', { revision: '1' }),
      rename: note('rename'),
      showTypes: note('showTypes'),
      ...files,
    },
    transfers: { offer: note('offer') },
    actions: { on: (id: string, h: Handler) => ((on[id] = h), reg), update: note('update') },
    views: {
      onMessage: (_: string, h: Handler) => ((on.message = h), reg),
      watch: (_: string, h: Handler) => ((on.watch = h), Promise.resolve(reg)),
      list: () => Promise.resolve([{ placement: 5, reveal: note('show') }]),
      open: note('openView'),
    },
  }
  await plugin.activate(ctx as never)
  asked.length = 0
  const at = {
    instance: 'i1',
    placement: 5,
    from: { client: 1, project: 'p1' },
    post: (m: Record<string, unknown>) => Promise.resolve(void heard.push(m)),
  }
  return { asked, heard, on, kept, say: (m: unknown) => Promise.resolve(on.message(m, at)) }
}

Deno.test('a page hears each folder it has open, and which are open is kept', async () => {
  const r = await rig({}, { open: ['src', 7] })
  equal(await r.say({ t: 'start' }), { open: ['src'], project: 'shop', folder: '/work/shop' })
  await r.say({ t: 'dirs', dirs: [['', 1000], ['docs', 1000]] })
  await wait(20)
  equal(r.heard.map((m) => [m.dir, m.rows, m.total, m.first, m.last]), [
    ['', [['out', 1, 1], ['a.md', 0, 0]], 2, true, true],
    ['docs', [['out', 1, 1], ['a.md', 0, 0]], 2, true, true],
  ])
  equal(r.kept.open, ['docs'])
})

Deno.test('what git ignores goes and comes with the switch, which is kept', async () => {
  const r = await rig()
  await r.say({ t: 'dirs', dirs: [['', 1000]] })
  await wait(20)
  r.heard.length = 0
  await r.on.ignored()
  await wait(5)
  equal(r.heard[0].rows, [['a.md', 0, 0]])
  equal(r.kept.ignored, false)
  equal(r.asked.at(-1), ['update', 'ignored', { pressed: false }])
})

Deno.test('the question before the Trash holds up no message, and a refusal is told when it comes', async () => {
  let no: (e: unknown) => void = () => {}
  const r = await rig({ trash: () => new Promise((_, reject) => (no = reject)) })
  const answered = await Promise.race([r.say({ t: 'trash', path: 'a.md' }).then(() => true), wait(200).then(() => false)])
  equal(answered, true)
  no(new AgentloftError('unavailable', 'there is no Trash', { reason: 'noTrash' }))
  await wait(5)
  equal(r.heard, [{ t: 'say', text: 'There is no Trash for this disk, so a.md stays where it is' }])
})

Deno.test('a filter past what the host looks for is said plainly; a newer one ends the older', async () => {
  const long = await rig({ search: () => Promise.reject(new AgentloftError('refused', 'above the cap', { reason: 'tooBig' })) })
  equal(await long.say({ t: 'search', words: 'a b' }), { files: [], more: false, tooLong: true })
  const r = await rig({
    search: (words: string, { signal }: { signal: AbortSignal }) =>
      new Promise((go, stop) => {
        signal.addEventListener('abort', () => stop(new AgentloftError('cancelled', 'aborted')))
        if (words === 'two') go({ files: [{ path: 'two.md', kind: 'file' }], more: false })
      }),
  })
  const one = r.say({ t: 'search', words: 'one' })
  equal(await r.say({ t: 'search', words: 'two' }), { files: [['two.md', 0]], more: false })
  equal(await one, null)
})

Deno.test('a new file is never written over another, opens once made, and says when its name is taken', async () => {
  const r = await rig()
  equal(await r.say({ t: 'make', path: 'notes/a.md', folder: false, open: true }), {})
  equal(r.asked, [['makeFolder', 'notes'], ['write', 'notes/a.md', '', { ifRevision: null }], ['open', 'notes/a.md', { keep: true }]])
  const taken = await rig({ write: () => Promise.reject(new AgentloftError('failed', 'changed', { reason: 'stale' })) })
  equal(await taken.say({ t: 'make', path: 'a.md', folder: false, open: true }), { why: 'a.md is there already' })
  equal(taken.asked, [])
})

Deno.test('one act of the person is one call', async () => {
  const r = await rig()
  await r.say({ t: 'open', path: 'a.md', keep: false })
  await r.say({ t: 'open', path: 'a.md', keep: true, place: 'overlay' })
  await r.say({ t: 'reveal', path: 'a.md' })
  await r.say({ t: 'download', path: 'src' })
  equal(r.asked, [['open', 'a.md', { keep: false }], ['open', 'a.md', { keep: true, place: 'overlay' }], ['reveal', 'a.md'], ['offer', 'src']])
})

Deno.test('a button acts on the page in the window it was pressed in, and gives it the keys', async () => {
  const r = await rig()
  await r.say({ t: 'start' })
  await r.on.newFile({ view: 5 }, { client: 2 })
  equal(r.heard, [])
  await r.on.newFile({ view: 5 }, { client: 1 })
  equal(r.heard, [{ t: 'make', folder: false }])
  equal(r.asked.at(-1), ['show', { client: 1 }])
})

Deno.test('a folder that was told already is read anew when the page asks for it', async () => {
  const r = await rig()
  await r.say({ t: 'dirs', dirs: [['', 1000], ['out', 1000]] })
  await wait(20)
  r.heard.length = 0
  await r.say({ t: 'dirs', dirs: [['', 1000], ['out', 1000]] })
  await wait(20)
  equal(r.heard, [])
  await r.say({ t: 'dirs', dirs: [['', 1000], ['out', 1000]], again: ['out'] })
  await wait(20)
  equal(r.heard.map((m) => m.dir), ['out'])
})

Deno.test('what went to the Trash is said, and every page looks again; a No says nothing', async () => {
  const r = await rig()
  await r.say({ t: 'start' })
  await r.say({ t: 'trash', path: 'docs/a.md' })
  await wait(20)
  equal(r.heard, [{ t: 'say', text: 'a.md is in the Trash' }, { t: 'again' }])
  const no = await rig({ trash: () => Promise.resolve(false) })
  await no.say({ t: 'start' })
  await no.say({ t: 'trash', path: 'docs/a.md' })
  await wait(20)
  equal(no.heard, [])
})

Deno.test('a rename makes the folder it goes to, and blames the right name', async () => {
  const r = await rig()
  equal(await r.say({ t: 'rename', from: 'a.ts', to: 'lib/b/a.ts' }), {})
  equal(r.asked, [['makeFolder', 'lib/b'], ['rename', 'a.ts', 'lib/b/a.ts']])
  r.asked.length = 0
  equal(await r.say({ t: 'rename', from: 'lib/a.ts', to: 'lib/c.ts' }), {})
  equal(r.asked, [['rename', 'lib/a.ts', 'lib/c.ts']], 'its own folder is there')
  r.asked.length = 0
  equal(await r.say({ t: 'rename', from: 'lib', to: 'lib/in/lib' }), { why: 'lib cannot go into itself' })
  equal(r.asked, [])
  const gone = await rig({ rename: () => Promise.reject(new AgentloftError('failed', 'none', { reason: 'notFound' })) })
  equal(await gone.say({ t: 'rename', from: 'a.ts', to: 'b.ts' }), { why: 'a.ts is not there any more' })
  const file = await rig({
    makeFolder: () => Promise.reject(new AgentloftError('failed', 'there', { reason: 'exists' })),
    rename: () => Promise.reject(new AgentloftError('failed', 'none', { reason: 'notFound' })),
    stat: () => Promise.resolve({ kind: 'file' }),
  })
  equal(await file.say({ t: 'rename', from: 'a.ts', to: 'b.md/a.ts' }), { why: 'b.md is not a folder' })
})
