import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { Bridge, OpenWindow } from '@agentloft/sdk/bridge.ts'
import type { AgentStatus, AskBeforeClose, ErrorCode, GuestInfo, LayoutRefusal, Methods, Settings, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it, vi } from 'vitest'
import type { Ask } from '../context.ts'
import type { Model } from '../session/model.ts'
import { closesSent, createActions, downNotice, lostSight, openOwn, refusalWords, type ActionDeps, type Call } from './actions.ts'
import { focus } from '../terminal/focus.ts'

const system = vi.hoisted(() => ({ opened: [] as string[] }))
vi.mock('../files/system.ts', () => ({ openInSystem: async (_: string, path: string) => void system.opened.push(path), reveal: null, download: null, REVEAL: '' }))

const tab = (terminal: number): TabInfo => ({
  terminal,
  project: 'p1',
  title: `t${terminal}`,
  kind: 'shell',
  argv: null,
  run: 1,
  state: { kind: 'running' },
})

const guest = (name: string, over: Partial<GuestInfo> = {}): GuestInfo => ({
  id: `g-${name}`,
  name,
  project: 'p1',
  scope: 'all',
  tabs: [],
  online: true,
  since: '2026-12-17T10:00:00Z',
  ...over,
})

const layout: Layout = {
  main: [{ kind: 'pane', terminal: 1 }, { kind: 'split', id: 'n1', axis: 'row', children: [{ kind: 'pane', terminal: 2 }, { kind: 'pane', terminal: 3 }] }],
  left: [],
  right: [],
  bottom: [],
  overlays: [],
  slots: [],
}

function model(guests: GuestInfo[]): Model {
  return {
    me: { kind: 'owner', device: 'd1', trusted: true },
    projects: [{ id: 'p1', name: 'harbor', folder: '/code/harbor', color: 'blue', open: true } as Model['projects'][number]],
    tabs: { p1: [tab(1), tab(2), tab(3)] },
    layouts: { p1: { rev: 4, layout } },
    repaired: {},
    pages: {},
    rooms: {},
    files: {},
    settings: null,
    access: { devices: [], guests, invites: [] },
    recent: [],
    plugins: [],
    views: {},
    actions: [],
  }
}

/** A window's actions over a fake daemon that answers every layout change with the next revision. */
function win(guests: GuestInfo[]) {
  const notices: string[] = []
  const asked: Ask[] = []
  let calls = 0
  const m = model(guests)
  const call = ((method: keyof Methods) => {
    // A fake that loops would never end the test: it answers a few calls at most.
    if (++calls > 10) throw new Error('too many calls')
    return method.startsWith('layout.') ? Promise.resolve({ rev: 5 }) : Promise.resolve({})
  }) as Call
  const actions = createActions({
    call,
    project: () => m.projects[0]!,
    model: () => m,
    shown: () => 1,
    notice: (text) => notices.push(text),
    ask: (d) => asked.push(d),
    panels: () => null,
    opened: () => {},
    openedPage: () => {},
    openedRoom: () => {},
    openedFile: () => {},
    openedCommand: () => {},
    closed: () => {},
    openProject: () => {},
    showTab: () => {},
  })
  return { actions, notices, asked }
}

/** A refusal's words, checked to be one sentence. */
function sentence(e: unknown): string {
  const words = refusalWords(e)
  expect(words, String(e)).toMatch(/^[A-Za-z].*[.]$/)
  return words
}

const nothing = () => {}
/** What a window's actions ask of the window, for one that shows nothing. */
const deps = (m: Model): Omit<ActionDeps, 'call'> => ({
  project: () => m.projects[0]!,
  model: () => m,
  shown: () => 1,
  notice: nothing,
  ask: nothing,
  panels: () => null,
  opened: nothing,
  openedPage: nothing,
  openedRoom: nothing,
  openedFile: nothing,
  openedCommand: nothing,
  closed: nothing,
  openProject: nothing,
  showTab: nothing,
})

describe('actions', () => {
  it('a file opened another way is shown where it went; the system’s app shows itself', async () => {
    const m = model([])
    const shown: string[] = []
    const answers: Methods['files.openWith']['result'][] = [
      { kind: 'file', file: { id: 5, project: 'p1', path: 'a.sh', opener: { kind: 'card' }, preview: false, generation: 1 } },
      { kind: 'terminal', terminal: 9, path: 'a.sh' },
      { kind: 'system', path: 'a.sh' },
    ]
    const actions = createActions({
      ...deps(m),
      call: (() => Promise.resolve(answers.shift())) as Call,
      openedFile: (file) => shown.push(`file ${file}`),
      openedCommand: (terminal) => shown.push(`terminal ${terminal}`),
    })
    for (let i = 0; i < 3; i++) await actions.openFileWith({ project: 'p1', path: 'a.sh' }, { opener: { kind: 'system' }, place: 'tab', always: false })
    expect(shown).toEqual(['file 5', 'terminal 9'])
  })

  it('a web address opens as a page of the Browser, beside a file where a split can be, else as a tab', async () => {
    const m = model([])
    const did: unknown[] = []
    let full = false
    const call = ((method: string, p: { address?: string }) => {
      did.push([method, p])
      if (method === 'layout.move' && full) return Promise.reject(new ProtocolError('failed', 'full', undefined, { kind: 'full', cap: 8 }))
      return p.address === 'https://no/' ? Promise.reject(new Error('no')) : Promise.resolve(method === 'browser.open' ? { page: { id: 7 } } : { rev: 2 })
    }) as unknown as Call
    const notices: string[] = []
    const actions = createActions({ ...deps(m), call, notice: (t) => notices.push(t), openedPage: (page) => did.push(page) })
    await actions.openAddress('https://a.b/')
    expect(did.splice(0)).toEqual([['browser.open', { project: 'p1', address: 'https://a.b/', new: true }], 7])
    const beside = [
      ['browser.open', { project: 'p1', address: 'https://a.b/', new: true, place: 'tab' }],
      ['layout.move', { project: 'p1', item: { kind: 'page', page: 7 }, to: { kind: 'beside', pane: { file: 3 }, side: 'right' } }],
      7,
    ]
    await actions.openAddress('https://a.b/', 3)
    expect(did.splice(0)).toEqual(beside)
    full = true
    await actions.openAddress('https://a.b/', 3)
    expect([did.splice(0), notices]).toEqual([beside, []])
    await expect(actions.openAddress('https://no/')).rejects.toThrow('no')
  })

  it('a double click starts the system’s app once; a click later on, again', async () => {
    const at = vi.spyOn(performance, 'now').mockReturnValue(1000)
    system.opened.length = 0
    const m = model([])
    const actions = createActions({ ...deps(m), call: ((_, p) => Promise.resolve({ kind: 'system', path: (p as { path: string }).path })) as Call })
    const open = (path: string, keep: boolean) => actions.openFile({ project: 'p1', path, keep })
    await Promise.all([open('a.pdf', false), open('a.pdf', true)])
    expect(system.opened).toEqual(['a.pdf'])
    await open('b.pdf', false)
    at.mockReturnValue(3000)
    await open('b.pdf', false)
    expect(system.opened).toEqual(['a.pdf', 'b.pdf', 'b.pdf'])
    at.mockRestore()
  })

  it('docking tells who loses sight', { timeout: 2000 }, async () => {
    const w = win([
      guest('Sam'),
      guest('Ann', { online: false }),
      guest('Bob', { scope: 'only', tabs: [2] }),
      guest('Eve', { project: 'p2' }),
    ])
    expect(await w.actions.move({ kind: 'terminal', terminal: 1 }, { kind: 'dock', where: 'bottom' })).toBe(5)
    expect(w.notices).toEqual(['Sam no longer sees it.'])

    // A split held by two guests' scopes: both are named.
    w.notices.length = 0
    await w.actions.move({ kind: 'node', node: 'n1' }, { kind: 'dock', where: 'right' })
    expect(w.notices).toEqual(['Sam and Bob no longer see it.'])

    // A move that keeps it in the tab row hides it from nobody.
    w.notices.length = 0
    await w.actions.move({ kind: 'terminal', terminal: 1 }, { kind: 'tab' })
    expect(w.notices).toEqual([])

    // Nobody watching: no notice.
    const alone = win([guest('Ann', { online: false })])
    await alone.actions.move({ kind: 'terminal', terminal: 1 }, { kind: 'dock', where: 'bottom' })
    expect(alone.notices).toEqual([])
  })

  it('nobody loses sight of a file opened in a terminal program: no guest saw it', () => {
    const m: Model = { ...model([guest('Sam')]), tabs: { p1: [{ ...tab(1), file: { path: 'notes.md' } }, tab(2)] } }
    expect(lostSight(m, 'p1', [1])).toBeNull()
    expect(lostSight(m, 'p1', [1, 2])).toBe('Sam no longer sees it.')
  })

  it('a stop has its own words', () => {
    const stopped = downNotice({ kind: 'stopped' }, false)
    const lost = downNotice({ kind: 'reconnecting', attempt: 1, inMs: 500, at: 0 }, false)
    expect(stopped?.title).toBe('agentloft is stopped')
    expect(stopped?.text).toMatch(/start/i)
    expect(stopped?.countdown).toBe(false)
    expect(stopped?.text).not.toMatch(/reconnecting|trying again/i)
    expect(lost?.countdown).toBe(true)
    expect(lost?.title).not.toBe(stopped?.title)
    // A guest cannot start it: told who can.
    expect(downNotice({ kind: 'stopped' }, true)?.text).toMatch(/host/i)
    expect(downNotice({ kind: 'live' }, false)).toBeNull()
  })

  it('each refusal is a sentence', () => {
    const codes: ErrorCode[] = ['notHello', 'unauthenticated', 'protocolMismatch', 'badMessage', 'unknownMethod', 'badParams', 'refused', 'limited', 'failed', 'inputFull']
    for (const code of codes) {
      const words = sentence(new ProtocolError(code, 'raw words from the daemon', code === 'limited' ? 3000 : undefined))
      expect(words).not.toContain(code)
    }
    const refusals: LayoutRefusal[] = [{ kind: 'gone' }, { kind: 'nested' }, { kind: 'noHost' }, { kind: 'full', cap: 16 }, { kind: 'full', cap: 8 }, { kind: 'full', cap: 4 }, { kind: 'full', cap: 2 }, { kind: 'full', cap: 64 }]
    const said = refusals.map((r) => sentence(new ProtocolError('failed', 'at most', undefined, r)))
    expect(new Set(said).size).toBe(said.length)
    expect(said[3]).toBe('A group holds 16 tabs at most.')
    expect(said[4]).toBe('A split holds 8 panes at most.')
    for (const [i, cap] of [16, 8, 4, 2, 64].entries()) expect(said[3 + i]).toContain(String(cap))
    expect(sentence(new ProtocolError('limited', 'slow down', 3000))).toContain('3 s')
    expect(sentence(new Error('socket closed'))).toBe('Socket closed.')
  })
})

const said = (reason: string, code: ErrorCode = 'refused') => refusalWords(new ProtocolError(code, 'x', undefined, undefined, reason))

describe('why an agent did not open', () => {
  it('each reason the daemon gives says what to do, whatever code carries it', () => {
    expect(said('agentNotInstalled')).toBe('The agent is not installed on this computer. Install it from the + menu or in Settings › Agents.')
    expect(said('agentNotApproved', 'failed')).toBe('Its plugin is not approved yet: choose the agent in the + menu to review it.')
    expect(said('agentOff')).toBe('Its plugin is off in this project. Turn it on in Settings › Agents.')
    expect(said('adapterFailed')).toBe('Its plugin stopped working. Its page in Settings › Plugins has the log and Restart.')
    expect(said('modelNotListed')).toBe('That model is no longer offered. Pick another in the entry’s dialog in Settings › New tab menu.')
    expect(said('noIsolatedMode')).toBe('This agent has no isolated mode.')
    expect(said('untrustedFolder')).toBe('The agent does not trust this project’s folder yet. Start it once in a terminal here and accept the folder.')
    expect(said('homeSourceBroken')).toBe('The agent’s own settings could not be read. Its plugin’s log in Settings › Plugins says why.')
    // A reason it does not know falls back to the code's words.
    expect(said('somethingNew')).toBe('This window may not do that, or what it names is gone.')
  })
})

const agent = (terminal: number, status: AgentStatus): TabInfo => ({
  ...tab(terminal),
  kind: 'agent',
  argv: ['claude'],
  agent: { agent: 'claude', label: 'Claude Code', mark: 'C', status, isolated: false, queued: 0, freshOffer: false },
})
const command = (terminal: number, state: TabInfo['state']): TabInfo => ({ ...tab(terminal), kind: 'command', argv: ['sleep', '9'], state })

/** Closing `t` (one tab, or several at once), under the setting and the project's own value: whether it asked, and
 * what closed at once. */
async function closing(one: TabInfo | TabInfo[], setting?: AskBeforeClose, own?: AskBeforeClose, o: { front?: 'idle' | 'busy' | 'no answer'; clicks?: number } = {}) {
  const ts = Array.isArray(one) ? one : [one]
  const t = ts[0]!
  const asked: Ask[] = []
  const closed: unknown[] = []
  const m = model([])
  const settings = setting ? ({ askBeforeClose: setting } as Settings) : null
  const project = { ...m.projects[0]!, ...(own ? { askBeforeClose: own } : {}) }
  const mm: Model = { ...m, settings, projects: [project], tabs: { p1: ts } }
  let looked = 0
  const actions = createActions({
    call: ((method: keyof Methods, params: unknown) => {
      if (method === 'terminal.close') closed.push(params)
      if (method === 'terminal.foreground') {
        looked++
        return o.front === 'no answer' ? Promise.reject(new Error('timeout')) : Promise.resolve({ running: o.front === 'busy' })
      }
      return Promise.resolve({})
    }) as Call,
    project: () => project,
    model: () => mm,
    shown: () => t.terminal,
    notice: () => {},
    ask: (d) => asked.push(d),
    panels: () => null,
    opened: () => {},
    openedPage: () => {},
    openedRoom: () => {},
    openedFile: () => {},
    openedCommand: () => {},
    closed: () => {},
    openProject: () => {},
    showTab: () => {},
  })
  for (let i = 0; i < (o.clicks ?? 1); i++) actions.close(ts.map((x) => x.terminal))
  await new Promise((r) => setTimeout(r))
  return { asked: asked.length > 0, closed: closed.length > 0, times: asked.length + closed.length, looked, here: ts.map((x) => closesSent.has(x.terminal)) }
}

/** Closing plugin view 7 (its page saved, or `dirty`), under the setting and the project's own value. */
function closingView(setting?: AskBeforeClose, own?: AskBeforeClose, o: { dirty?: boolean } = {}) {
  const asked: Ask[] = []
  const closed: unknown[] = []
  const m = model([])
  const settings = setting ? ({ askBeforeClose: setting } as Settings) : null
  const project = { ...m.projects[0]!, ...(own ? { askBeforeClose: own } : {}) }
  const view = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Notes', backend: 'up', dirty: o.dirty ?? false, hosts: ['tab'] } as ViewInfo
  const mm: Model = { ...m, settings, projects: [project], views: { 7: view } }
  const actions = createActions({
    call: ((method: keyof Methods, params: unknown) => {
      if (method === 'view.close') closed.push(params)
      return Promise.resolve({})
    }) as Call,
    project: () => project,
    model: () => mm,
    shown: () => 1,
    notice: () => {},
    ask: (d) => asked.push(d),
    panels: () => null,
    opened: () => {},
    openedPage: () => {},
    openedRoom: () => {},
    openedFile: () => {},
    openedCommand: () => {},
    closed: () => {},
    openProject: () => {},
    showTab: () => {},
  })
  actions.closeView(7)
  return { asked, closed: closed.length > 0 }
}

describe('closing several tabs at once (a split, a group)', () => {
  it('asks first, unless the project says never', { timeout: 2000 }, async () => {
    const two = [tab(1), agent(2, 'waiting')]
    expect(await closing(two)).toMatchObject({ asked: true, closed: false })
    expect(await closing(two, 'always')).toMatchObject({ asked: true, closed: false })
    expect(await closing(two, 'never')).toMatchObject({ asked: false, closed: true })
    expect(await closing(two, 'always', 'never')).toMatchObject({ asked: false, closed: true })
  })
})

describe('a close from here', () => {
  it('is marked as this window’s once it is sent, not while it asks (it may be cancelled)', { timeout: 2000 }, async () => {
    closesSent.clear()
    expect((await closing(agent(11, 'busy'))).here).toEqual([false])
    expect((await closing(agent(12, 'waiting'))).here).toEqual([true])
    expect((await closing([agent(13, 'busy'), tab(14)], 'never')).here).toEqual([true, true])
    closesSent.clear()
  })
})

describe('closing one tab asks first', () => {
  it('by default, only when it is running something', { timeout: 2000 }, async () => {
    for (const s of ['busy', 'starting', 'needsYou'] as const) expect(await closing(agent(1, s)), s).toMatchObject({ asked: true, closed: false })
    for (const s of ['waiting', 'exited', 'unknown'] as const) expect(await closing(agent(1, s)), s).toMatchObject({ asked: false, closed: true })
    expect(await closing(command(1, { kind: 'running' }))).toMatchObject({ asked: true, closed: false })
    expect(await closing(command(1, { kind: 'exited', code: 0, closed: false }))).toMatchObject({ asked: false, closed: true })
    expect(await closing(tab(1)), 'an idle shell').toMatchObject({ asked: false, closed: true })
    expect(await closing(agent(1, 'busy'), 'whenRunning')).toMatchObject({ asked: true, closed: false })
  })

  it('a shell asks while something runs in it, as the daemon says; with no answer it asks too', { timeout: 2000 }, async () => {
    expect(await closing(tab(1), undefined, undefined, { front: 'idle' })).toMatchObject({ asked: false, closed: true, looked: 1 })
    expect(await closing(tab(1), undefined, undefined, { front: 'busy' })).toMatchObject({ asked: true, closed: false })
    expect(await closing(tab(1), undefined, undefined, { front: 'no answer' })).toMatchObject({ asked: true, closed: false })
    expect(await closing(tab(1), 'never', undefined, { front: 'busy' })).toMatchObject({ asked: false, closed: true, looked: 0 })
    expect(await closing({ ...tab(1), state: { kind: 'exited', code: 0, closed: false } }, undefined, undefined, { front: 'busy' })).toMatchObject({ closed: true, looked: 0 })
    for (const front of ['idle', 'busy'] as const) expect(await closing(tab(1), undefined, undefined, { front, clicks: 2 }), `two clicks, ${front}`).toMatchObject({ times: 1, looked: 1 })
  })

  it('never, or always, as the setting says', { timeout: 2000 }, async () => {
    expect(await closing(agent(1, 'busy'), 'never')).toMatchObject({ asked: false, closed: true })
    expect(await closing(command(1, { kind: 'running' }), 'never')).toMatchObject({ asked: false, closed: true })
    expect(await closing(tab(1), 'always')).toMatchObject({ asked: true, closed: false })
    expect(await closing(agent(1, 'waiting'), 'always')).toMatchObject({ asked: true, closed: false })
  })

  it('the project’s own value wins over the setting', { timeout: 2000 }, async () => {
    expect(await closing(agent(1, 'busy'), 'always', 'never')).toMatchObject({ asked: false, closed: true })
    expect(await closing(tab(1), 'never', 'always')).toMatchObject({ asked: true, closed: false })
    expect(await closing(tab(1), 'always', 'whenRunning')).toMatchObject({ asked: false, closed: true })
  })

  it('a plugin view never asks here, whatever the setting and the project say', { timeout: 2000 }, () => {
    for (const setting of [undefined, 'never', 'whenRunning', 'always'] as const)
      for (const own of [undefined, 'never', 'whenRunning', 'always'] as const) expect(closingView(setting, own), `${setting}, ${own}`).toEqual({ asked: [], closed: true })
    expect(closingView('always', undefined, { dirty: true }), 'the daemon asks the page instead').toEqual({ asked: [], closed: true })
  })

  it('an answered question closes it', { timeout: 2000 }, () => {
    const w = win([])
    w.actions.close([1], { asked: true })
    expect(w.asked).toEqual([])
  })
})

/** A desktop app whose other windows show `others`; what it was asked to open, and what was shown here. */
const app = (others: (string | null)[]) => {
  const opened: [string, number | undefined][] = []
  const shown: string[] = []
  const windows: OpenWindow[] = [{ window: 1, project: null, here: true }, ...others.map((project, i) => ({ window: i + 2, project, here: false }))]
  const bridge = { windows: async () => windows, openProject: async (id: string, terminal?: number) => void opened.push([id, terminal]) } as unknown as Bridge
  return { bridge, opened, shown, show: (what: string) => () => void shown.push(what) }
}

describe('opening a project', () => {
  it('in the desktop app opens it in its own window, and this window keeps its project', async () => {
    const a = app([])
    await openOwn({ project: 'p2' }, 'p1', a.show('p2'), a.bridge)
    expect([a.opened, a.shown]).toEqual([[['p2', undefined]], []])
  })

  it("picking this window's own project stays here", async () => {
    const a = app([])
    await openOwn({ project: 'p1' }, 'p1', a.show('p1'), a.bridge)
    expect([a.opened, a.shown]).toEqual([[], ['p1']])
  })

  it('a window with no project shows it, unless another window does', async () => {
    const a = app(['p3'])
    await openOwn({ project: 'p2' }, null, a.show('p2'), a.bridge)
    await openOwn({ project: 'p3' }, null, a.show('p3'), a.bridge)
    expect([a.opened, a.shown]).toEqual([[['p3', undefined]], ['p2']])
  })

  it('in a browser this window goes to it', async () => {
    const a = app([])
    await openOwn({ project: 'p2' }, 'p1', a.show('p2'), null)
    expect([a.opened, a.shown]).toEqual([[], ['p2']])
  })

  it("a tab of another project is shown in that project's window; one of this project's, here", async () => {
    const a = app(['p2'])
    await openOwn({ project: 'p2', terminal: 7 }, 'p1', a.show('p2 t7'), a.bridge)
    await openOwn({ project: 'p1', terminal: 3 }, 'p1', a.show('p1 t3'), a.bridge)
    expect([a.opened, a.shown]).toEqual([[['p2', 7]], ['p1 t3']])
  })
})

describe('closing a file', () => {
  it('beside the shown terminal, with the keys in it, hands them back; one with the keys elsewhere leaves them', async () => {
    const main: Layout['main'] = [{ kind: 'split', id: 'n2', axis: 'row', children: [{ kind: 'pane', terminal: 1 }, { kind: 'file', file: 5 }] }]
    const m: Model = { ...model([]), files: { 5: { id: 5, project: 'p1', path: 'a.ts', opener: { kind: 'card' }, preview: false, generation: 1 } }, layouts: { p1: { rev: 4, layout: { ...layout, main } } } }
    const actions = createActions({ call: (() => Promise.resolve({})) as Call, project: () => m.projects[0]!, model: () => m, shown: () => 1, notice: () => {} } as unknown as Parameters<typeof createActions>[0])
    const close = async () => {
      actions.closeFile(5)
      await new Promise((done) => setTimeout(done))
    }
    focus.off()
    await close()
    expect(focus.terminal).toBe(1)
    focus.take(3)
    await close()
    expect(focus.terminal).toBe(3)
  })
})
