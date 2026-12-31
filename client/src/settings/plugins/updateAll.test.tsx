import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeApi, PERMS, plugin, staged } from './fixtures.ts'
import type { PluginApi, Staged } from './shapes.ts'
import { summary, UpdateAll } from './UpdateAll.tsx'
import { KEEP, KEEP_MS, UpdateRound, type System } from './updateAll.ts'

beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const some = (...ids: string[]) => ids.map((id) => plugin({ id, name: id.toUpperCase(), version: '1.0.0', update: { version: '1.1.0' } }))

const at = (id: string, commit: string) => ({ kind: 'index', id, url: 'https://example.org/x', tag: 'v1', commit }) as const

/** A daemon that stages 1.1.0 of each plugin with a new stage id each time; `change` alters what it stages or fails it. */
function daemon(change: (id: string, time: number) => Partial<Staged> = () => ({}), over: Partial<PluginApi> = {}) {
  const times = new Map<string, number>()
  const open = new Map<string, string>()
  const versions = new Map(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => [id, '1.0.0']))
  /** The commit of whatever is installed at the end. */
  const is = { commit: 'new' }
  const f = fakeApi({
    stage: async (source) => {
      const id = 'plugin' in source ? source.plugin : ''
      const time = (times.get(id) ?? 0) + 1
      times.set(id, time)
      const more = change(id, time)
      open.set(`${id}-${time}`, id)
      return staged({
        stage: `${id}-${time}`,
        plugin: { id, name: id.toUpperCase(), version: '1.1.0' },
        installed: { version: '1.0.0', source: { kind: 'bundled', path: '/x' } },
        source: at(id, 'new'),
        manifestHash: `hash-${id}`,
        permissions: [],
        kept: [],
        ...more,
      })
    },
    discard: async (stage) => void open.delete(stage),
    approve: async ({ stage }) => {
      const id = open.get(stage)
      if (!id) throw new Error('no such stage: stage it again')
      open.delete(stage)
      versions.set(id, '1.1.0')
      return { plugin: plugin({ id, name: id.toUpperCase(), version: '1.1.0' }) }
    },
    list: async () => ({ plugins: [...versions].map(([id, version]) => plugin({ id, version, source: at(id, is.commit) })), secrets: { backend: 'keyfile', state: 'ready' } }),
    ...over,
  })
  return { ...f, open, versions, is, did: (name: string) => f.calls.filter((c) => c[0] === name).map((c) => c[1]) }
}
const refuse = (words: string): never => {
  throw new Error(words)
}

const lost = () => Promise.reject(new ConnectionClosed())
const late = () => Promise.reject(new ProtocolError('timeout', 'no answer in time'))
const full = () => Promise.reject(new Error('the disk is full'))
/** How a round of one plugin ends when its approval goes this way. */
async function end(approve: (d: ReturnType<typeof daemon>) => PluginApi['approve'], over: Partial<PluginApi> = {}) {
  const d = daemon()
  const r = new UpdateRound({ ...d.api, approve: approve(d), ...over }, some('a'), null)
  await r.read()
  await r.run()
  expect(r.step).toBe('done')
  return { at: r.rows[0]!.at, now: r.rows[0]!.now, says: summary(r.rows, r.step) }
}

describe('a round of updates', () => {
  it('reads each, installs nothing before the yes, then approves each stage it showed', async () => {
    const d = daemon()
    const r = new UpdateRound(d.api, some('a', 'b', 'c'), null)
    await r.read()
    expect(r.step).toBe('ready')
    expect(d.did('approve')).toEqual([])
    await r.run()
    expect(r.step).toBe('done')
    expect(d.did('approve')).toEqual([{ stage: 'a-1' }, { stage: 'b-1' }, { stage: 'c-1' }])
    expect(r.rows.map((x) => x.at)).toEqual(['updated', 'updated', 'updated'])
  })

  it('one that cannot be read and one that fails stop no other, and each says why', async () => {
    const d = daemon((id) => (id === 'a' ? refuse('the tag is gone') : {}))
    const { api } = d
    const r = new UpdateRound({ ...api, approve: (p) => (p.stage === 'b-1' ? Promise.reject(new Error('the disk is full')) : api.approve(p)) }, some('a', 'b', 'c'), null)
    await r.read()
    expect(r.step).toBe('ready')
    await r.run()
    expect(r.rows.map((x) => [x.at, x.why])).toEqual([['cannot', 'the tag is gone'], ['not', 'the disk is full'], ['updated', undefined]])
    expect(d.open.size).toBe(0)
  })

  it('in a desktop app older than the page the system is asked about each stage, and a no is no for that one alone', async () => {
    const d = daemon()
    const asked: unknown[] = []
    const r = new UpdateRound(d.api, some('a', 'b'), async (what) => {
      asked.push(what)
      return what.stage === 'a-1' ? null : 'yes-b'
    })
    await r.read()
    expect(asked).toEqual([])
    await r.run()
    expect(asked).toEqual([
      { kind: 'install', stage: 'a-1', manifestHash: 'hash-a' },
      { kind: 'install', stage: 'b-1', manifestHash: 'hash-b' },
    ])
    expect(d.did('approve')).toEqual([{ stage: 'b-1', approval: 'yes-b' }])
    expect(r.rows.map((x) => [x.at, x.why])).toEqual([['not', 'You did not allow it.'], ['updated', undefined]])
    expect(d.open.size).toBe(0)
  })

  it('in the desktop app one question covers them all, then each stage gets its own approval', async () => {
    const d = daemon()
    const did: unknown[] = []
    const answers = [false, true]
    const system: System = {
      see: async (stage) => stage !== 'b-1',
      ask: async (all) => (did.push(['ask', ...all.map((x) => x.stage)]), answers.shift()!),
      approve: async (one) => (did.push(one), `yes-${one.stage}`),
    }
    const r = new UpdateRound(d.api, some('a', 'b', 'c'), () => Promise.reject(new Error('asked about one')), system)
    await r.read()
    expect(r.rows.map((x) => x.at)).toEqual(['ready', 'cannot', 'ready'])
    await r.run()
    // A no: nothing is updated, and the dialog is as it was.
    expect(r.step).toBe('ready')
    expect(d.did('approve')).toEqual([])
    await r.run()
    expect(did).toEqual([['ask', 'a-1', 'c-1'], ['ask', 'a-1', 'c-1'], { stage: 'a-1', manifestHash: 'hash-a' }, { stage: 'c-1', manifestHash: 'hash-c' }])
    expect(d.did('approve')).toEqual([{ stage: 'a-1', approval: 'yes-a-1' }, { stage: 'c-1', approval: 'yes-c-1' }])
    expect(d.open.size).toBe(0)
  })

  it('a question that cannot be asked updates nothing, and says why', async () => {
    const d = daemon()
    const r = new UpdateRound(d.api, some('a', 'b'), null, { see: async () => true, ask: () => refuse('agentloft is not connected'), approve: async () => 'x' })
    await r.read()
    await r.run()
    expect(r.step).toBe('done')
    expect(r.rows.map((x) => x.why)).toEqual(['agentloft is not connected', 'agentloft is not connected'])
    expect(d.did('approve')).toEqual([])
    r.leave()
    expect(d.open.size).toBe(0)
  })

  it('keeps few stages open; the rest are fetched again, and only what the person saw is installed', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const other: Record<string, Partial<Staged>> = {
      e: { manifestHash: 'another' },
      f: { source: { kind: 'git', url: 'https://github.com/x/f', tag: 'v1.1.0', commit: 'moved' } },
    }
    const d = daemon((id, time) => (time === 2 ? (other[id] ?? {}) : {}))
    const r = new UpdateRound(d.api, some(...ids), null)
    await r.read()
    expect(d.open.size).toBe(KEEP)
    await r.run()
    expect(r.rows.filter((x) => x.at === 'updated').map((x) => x.id)).toEqual(['a', 'b', 'c', 'd', 'g'])
    expect(r.rows.find((x) => x.id === 'e')?.why).toMatch(/changed after you looked/)
    expect(r.rows.find((x) => x.id === 'f')?.why).toMatch(/changed after you looked/)
    expect(d.open.size).toBe(0)
  })

  it('a stage the daemon will have let go by now is fetched again', async () => {
    let now = 0
    const d = daemon()
    const r = new UpdateRound(d.api, some('a', 'b'), null, null, () => now)
    await r.read()
    now = KEEP_MS
    await r.run()
    expect(d.did('approve')).toEqual([{ stage: 'a-2' }, { stage: 'b-2' }])
  })

  it('an older version, or data left from elsewhere, is left to its own dialog', async () => {
    const d = daemon((id) => (id === 'a' ? { downgrade: true } : id === 'b' ? { oldData: { source: { kind: 'bundled', path: '/y' } } } : {}))
    const r = new UpdateRound(d.api, some('a', 'b', 'c'), null)
    await r.read()
    await r.run()
    expect(d.did('approve')).toEqual([{ stage: 'c-1' }])
    expect(r.rows.map((x) => x.at)).toEqual(['cannot', 'cannot', 'updated'])
  })

  it('one taken off meanwhile, or that takes kinds of file, is in no batch, in a browser too', async () => {
    const d = daemon((id) => (id === 'a' ? { installed: undefined as never } : id === 'b' ? { takes: ['Opens .sh files, instead of Editor'] } : {}))
    const r = new UpdateRound(d.api, some('a', 'b', 'c'), null)
    await r.read()
    expect(r.rows.map((x) => [x.id, x.at])).toEqual([['a', 'cannot'], ['b', 'cannot'], ['c', 'ready']])
    await r.run()
    expect(d.did('approve')).toEqual([{ stage: 'c-1' }])
    expect(d.open.size).toBe(0)
  })

  it('at the end the daemon says what is installed, and what it did not say is not claimed', async () => {
    expect(await end(() => full)).toEqual({ at: 'not', now: '1.0.0', says: 'Nothing was updated. Not updated: A.' })
    // Another window installed a version meanwhile, or took it off.
    expect(await end((d) => () => (d.versions.set('a', '1.0.5'), full()))).toMatchObject({ at: 'not', now: '1.0.5' })
    expect(await end((d) => () => (d.versions.delete('a'), full()))).toMatchObject({ at: 'not', now: null })
    // The connection closed: the daemon went on to the end, or may still be at it.
    expect(await end((d) => () => (d.versions.set('a', '1.1.0'), lost()))).toMatchObject({ at: 'updated', says: '1 plugin updated.' })
    expect(await end(() => lost)).toEqual({ at: 'not', now: undefined, says: 'Not confirmed: A.' })
    // As for one that took too long: it may still run.
    expect(await end((d) => () => (d.versions.set('a', '1.1.0'), late()))).toMatchObject({ at: 'updated' })
    expect(await end(() => late)).toEqual({ at: 'not', now: undefined, says: 'Not confirmed: A.' })
    // The same version from another commit, or after this one was refused, is somebody else's.
    const others = (d: ReturnType<typeof daemon>) => () => (d.versions.set('a', '1.1.0'), (d.is.commit = 'other'), lost())
    expect(await end(others)).toEqual({ at: 'not', now: '1.1.0', says: 'Nothing was updated. Not updated: A.' })
    expect(await end((d) => () => (d.versions.set('a', '1.1.0'), full()))).toMatchObject({ at: 'not', now: '1.1.0' })
    expect(await end(() => full, { list: lost })).toEqual({ at: 'not', now: undefined, says: 'Not confirmed: A.' })
  })

  it('left while it reads, it lets every stage go, the ones that come later too', async () => {
    const d = daemon()
    const r = new UpdateRound(d.api, some('a', 'b', 'c'), null)
    const reading = r.read()
    r.leave()
    await reading
    expect(d.did('stage')).toHaveLength(2)
    expect(d.open.size).toBe(0)
  })
})

const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const button = () => screen.getByRole('button', { name: /^Update \d/ }) as HTMLButtonElement

describe('Update all', () => {
  it('shows versions and what is newly asked for, unfolded, before its button does anything', async () => {
    const d = daemon((id) => (id === 'b' ? { permissions: [{ ...PERMS[0]!, new: true }], kept: [PERMS[1]!] } : id === 'c' ? refuse('no such tag') : {}))
    let closed = 0
    render(<UpdateAll plugins={some('a', 'b', 'c')} api={d.api} confirm={null} onClose={() => void closed++} />)
    expect(button().disabled).toBe(true)
    // The second that arms it starts when there is something to read, not when the dialog opens.
    await wait()
    fireEvent.click(button())
    expect(button().disabled).toBe(true)
    expect(screen.getByRole('heading', { name: 'Update 2 plugins?' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('B asks for more than you allowed before. The other asks for nothing new. Can’t be updated now: C.')
    expect(screen.getAllByText('1.0.0 to 1.1.0')).toHaveLength(3)
    const fresh = screen.getByText('New').closest('li')!
    expect(fresh.textContent).toContain('Run gh as you, outside the sandbox')
    expect(fresh.closest('details')).toBeNull()
    expect(screen.getByText('no such tag')).toBeTruthy()
    await wait(1000)
    expect(d.did('approve')).toEqual([])
    // The one that asks for more is the first to be seen.
    expect(screen.getByRole('dialog', { hidden: true }).querySelector('.up-list b')!.textContent).toBe('B')
    fireEvent.click(button())
    await wait()
    expect(d.did('approve')).toEqual([{ stage: 'b-1' }, { stage: 'a-1' }])
    expect(screen.getByRole('status').textContent).toBe('2 plugins updated. Not updated: C.')
    const rows = screen.getAllByRole('listitem')
    expect(within(rows[0]!).getByText('Updated')).toBeTruthy()
    expect(within(rows[2]!).getByText('Stays at 1.0.0')).toBeTruthy()
    const last = screen.getAllByRole('button', { name: 'Close' }).at(-1)!
    expect(document.activeElement).toBe(last)
    fireEvent.click(last)
    await wait()
    expect(closed).toBe(1)
  })

  it('says "Stays at" only of what the daemon confirmed', async () => {
    const d = daemon(undefined, { approve: full, list: lost })
    render(<UpdateAll plugins={some('a')} api={d.api} confirm={null} onClose={cleanup} />)
    await wait()
    await wait(1000)
    fireEvent.click(button())
    await wait()
    await wait()
    expect(screen.getByText('Was at 1.0.0')).toBeTruthy()
    expect(screen.getByText('Not confirmed')).toBeTruthy()
    expect(screen.queryByText(/Stays at/)).toBeNull()
  })

  it('Not now lets the stages go', async () => {
    const d = daemon()
    render(<UpdateAll plugins={some('a', 'b')} api={d.api} confirm={null} onClose={cleanup} />)
    await wait()
    expect(d.open.size).toBe(2)
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await wait()
    expect(d.did('discard')).toEqual(['a-1', 'b-1'])
    expect(d.did('approve')).toEqual([])
  })
})
