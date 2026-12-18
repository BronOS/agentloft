import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { ErrorCode, GuestInfo, LayoutRefusal, Methods, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import type { Ask } from '../context.ts'
import type { Model } from '../session/model.ts'
import { createActions, downNotice, refusalWords, type Call } from './actions.ts'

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
    settings: null,
    access: { devices: [], guests, invites: [] },
    recent: [],
    plugins: [],
    views: {},
    actions: [],
  }
}

/** A window's actions over a fake daemon that answers every layout change with the next revision. */
function win(guests: GuestInfo[], viewClose: () => Promise<unknown> = () => Promise.resolve({})) {
  const notices: string[] = []
  const asked: Ask[] = []
  const over: number[] = []
  let calls = 0
  const m = model(guests)
  const call = ((method: keyof Methods) => {
    // A fake that loops would never end the test: it answers a few calls at most.
    if (++calls > 10) throw new Error('too many calls')
    if (method === 'view.close') return viewClose()
    return method.startsWith('layout.') ? Promise.resolve({ rev: 5 }) : Promise.resolve({})
  }) as Call
  const actions = createActions({
    call,
    project: () => m.projects[0]!,
    model: () => m,
    shown: () => 1,
    notice: (text) => notices.push(text),
    ask: (d) => asked.push(d),
    closeAsked: (placement) => over.push(placement),
    panel: () => {},
    opened: () => {},
    closed: () => {},
    openProject: () => {},
  })
  return { actions, notices, asked, over }
}

/** Lets a settled call's handlers run. */
const settle = () => new Promise((r) => setTimeout(r, 0))

/** A refusal's words, checked to be one sentence. */
function sentence(e: unknown): string {
  const words = refusalWords(e)
  expect(words, String(e)).toMatch(/^[A-Za-z].*[.]$/)
  return words
}

describe('actions', () => {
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

  it('a close of a view that ends, closed or kept, ends its question here', { timeout: 2000 }, async () => {
    const closed = win([])
    closed.actions.closeView(7)
    await settle()
    expect(closed.over).toEqual([7])
    // Kept: the daemon's question ran out, or the person elsewhere said go back.
    const kept = win([], () => Promise.reject(Object.assign(new Error('it has unsaved changes'), { code: 'refused' })))
    kept.actions.closeView(7)
    await settle()
    expect(kept.over).toEqual([7])
    expect(kept.notices).toHaveLength(1)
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
