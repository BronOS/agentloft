import type { FileInfo, Layout, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { cameSince, drawnIn, markable, newsOf, nextNews, NO_NEWS, opensOf } from './news.ts'

const file = (id: number, over: Partial<FileInfo> = {}): [number, FileInfo] => [id, { id, project: 'p1', path: `${id}.ts`, opener: { kind: 'card' }, preview: false, generation: 1, openedBy: 9, agentOpens: 1, ...over }]
/** One the person opened. */
const OWN: FileInfo = { id: 4, project: 'p1', path: '4.ts', opener: { kind: 'card' }, preview: false, generation: 1 }
/** The person's command for a file, in a terminal. */
const command = (terminal: number, agentOpens?: number): TabInfo => ({ terminal, project: 'p1', title: 'a.sh', kind: 'command', argv: null, run: 1, state: { kind: 'running' }, file: { path: 'a.sh', ...(agentOpens === undefined ? {} : { agentOpens }) } })
const none = new Map<number, TabInfo>()
const at = (id: number) => ({ kind: 'file' as const, file: id })
const layoutOf = (main: Layout['main'], over: Partial<Layout> = {}): Layout => ({ main, left: [], right: [], bottom: [], overlays: [], slots: [], ...over })

describe('what is new to a window', () => {
  it('what an agent opened since, whoever opened it first; a person’s own opens are none', () => {
    const was = opensOf(new Map([file(1), file(2), file(5), [4, OWN]]), new Map([[1, command(1, 1)], [2, command(2)]]))
    // 2: the agent's again, at the same line. 4: the agent opens the person's. 5: the person takes the agent's to a line.
    const now = opensOf(new Map([file(1), file(2, { agentOpens: 2 }), file(3), [4, { ...OWN, agentOpens: 1 }], file(5, { line: 8 })]), new Map([[1, command(1, 1)], [2, command(2, 1)]]))
    expect(cameSince(was, now)).toEqual(['f2', 'f3', 'f4', 't2'])
    // A daemon that restarted counts from nothing.
    expect(cameSince(was, opensOf(new Map([file(1, { agentOpens: 0 })]), none))).toEqual([])
  })

  it('what a window has seen is kept by project, for as long as its page', () => {
    const owner = {}
    newsOf(owner).set('p1', { opens: new Map(), keys: NO_NEWS })
    expect(newsOf(owner).get('p1')?.keys).toBe(NO_NEWS)
    expect(newsOf({}).size).toBe(0)
  })

  it('a mark stays until its tab is shown, or goes, or leaves the tab row', () => {
    const files = markable(new Map([file(1), file(2)]), none)
    const l = layoutOf([at(1), at(2)])
    // Told of before the layout holds it.
    const one = nextNews(NO_NEWS, ['f1'], files, layoutOf([]), new Set())
    expect([...one]).toEqual(['f1'])
    expect(nextNews(one, [], files, l, new Set(['f2']))).toBe(one)
    expect(nextNews(one, [], files, l, new Set(['f1'])).size).toBe(0)
    expect(nextNews(one, [], ['f2'], layoutOf([at(2)]), new Set()).size).toBe(0)
    expect(nextNews(one, [], files, layoutOf([], { right: [{ file: 1 } as Layout['right'][number]] }), new Set()).size).toBe(0)
    expect(nextNews(NO_NEWS, ['f1'], files, l, new Set(['f1']))).toBe(NO_NEWS)
  })

  it('the terminal of a command is marked as a pane is, and no other terminal', () => {
    const there = markable(new Map(), new Map([[1, command(1, 1)], [2, { ...command(2), file: undefined } as unknown as TabInfo]]))
    expect(there).toEqual(['t1'])
    const row = layoutOf([{ kind: 'pane', terminal: 1 } as Layout['main'][number]])
    const one = nextNews(NO_NEWS, ['t1'], there, row, new Set())
    expect([...one]).toEqual(['t1'])
    expect(nextNews(one, [], there, row, new Set(['t1'])).size).toBe(0)
    expect(nextNews(one, [], there, layoutOf([], { bottom: [{ kind: 'pane', terminal: 1 } as Layout['bottom'][number]] }), new Set()).size).toBe(0)
  })

  it('of a group only the member shown is drawn', () => {
    const l = layoutOf([{ kind: 'group', id: 'g', members: [at(1), at(2)] }])
    expect([...drawnIn(l, { selected: 'g', shown: { g: 'f2' }, focused: null })]).toEqual(['f2'])
    expect(drawnIn(l, { selected: null, shown: {}, focused: null }).size).toBe(0)
  })
})
