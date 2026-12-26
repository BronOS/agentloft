import type { FileInfo, Layout } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { cameSince, drawnIn, nextNews, NO_NEWS, placesOf } from './news.ts'

const file = (id: number, over: Partial<FileInfo> = {}): [number, FileInfo] => [id, { id, project: 'p1', path: `${id}.ts`, opener: { kind: 'card' }, preview: false, generation: 1, openedBy: 9, ...over }]
/** One the person opened. */
const OWN: FileInfo = { id: 4, project: 'p1', path: '4.ts', opener: { kind: 'card' }, preview: false, generation: 1 }
const at = (id: number) => ({ kind: 'file' as const, file: id })
const layoutOf = (main: Layout['main'], over: Partial<Layout> = {}): Layout => ({ main, left: [], right: [], bottom: [], overlays: [], slots: [], ...over })

describe('what is new to a window', () => {
  it('an agent’s file that came or went to another line; never a person’s own', () => {
    const was = placesOf(new Map([file(1), file(2)]))
    const now = placesOf(new Map([file(1), file(2, { line: 8 }), file(3), [4, OWN]]))
    expect(cameSince(was, now)).toEqual([2, 3])
  })

  it('a mark stays until its tab is shown, or goes, or leaves the tab row', () => {
    const files = new Map([file(1), file(2)])
    const l = layoutOf([at(1), at(2)])
    // Told of before the layout holds it.
    const one = nextNews(NO_NEWS, [1], files, layoutOf([]), new Set())
    expect([...one]).toEqual(['f1'])
    expect(nextNews(one, [], files, l, new Set(['f2']))).toBe(one)
    expect(nextNews(one, [], files, l, new Set(['f1'])).size).toBe(0)
    expect(nextNews(one, [], new Map([file(2)]), layoutOf([at(2)]), new Set()).size).toBe(0)
    expect(nextNews(one, [], files, layoutOf([], { right: [{ file: 1 } as Layout['right'][number]] }), new Set()).size).toBe(0)
    expect(nextNews(NO_NEWS, [1], files, l, new Set(['f1']))).toBe(NO_NEWS)
  })

  it('of a group only the member shown is drawn', () => {
    const l = layoutOf([{ kind: 'group', id: 'g', members: [at(1), at(2)] }])
    expect([...drawnIn(l, { selected: 'g', shown: { g: 'f2' }, focused: null })]).toEqual(['f2'])
    expect(drawnIn(l, { selected: null, shown: {}, focused: null }).size).toBe(0)
  })
})
