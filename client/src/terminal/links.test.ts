import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { linkPaths, REST_MS } from './links.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const line = (s: string) => ({ length: 80, isWrapped: false, getCell: (x: number) => ({ getWidth: () => 1, getChars: () => s[x] ?? '' }) })
/** Whose text the view draws. */
const A = { terminal: 1, run: 1 }
const B = { terminal: 2, run: 1 }

function setup(text: string[], files: Record<string, string>, mac = true, asks: object = {}) {
  let provider: ILinkProvider | null = null
  const modes = { mouseTrackingMode: 'none' }
  const lines = [...text]
  const term = {
    cols: 80,
    modes,
    hasSelection: () => false,
    buffer: { active: { get length() { return lines.length }, getLine: (y: number) => (lines[y] === undefined ? undefined : line(lines[y])) } },
    registerLinkProvider: (p: ILinkProvider) => ((provider = p), { dispose: () => {} }),
  } as unknown as Terminal
  const host = document.createElement('div')
  const inner = host.appendChild(document.createElement('div'))
  const reported = vi.fn()
  inner.addEventListener('mousedown', reported)
  const look = vi.fn(async (_terminal: number, words: string[]) => words.map((w) => files[w] ?? null))
  const open = vi.fn()
  const at0: { drawn: typeof A | null } = { drawn: A }
  const links = linkPaths(term, host, { look, open, drawn: () => at0.drawn, asks }, mac)
  const ask = async (row: number) => {
    const got = vi.fn<(l: ILink[] | undefined) => void>()
    provider!.provideLinks(row, got)
    return got
  }
  const at = async (row: number) => {
    const got = await ask(row)
    await vi.advanceTimersByTimeAsync(REST_MS)
    return got.mock.calls[0]?.[0] ?? []
  }
  const press = (over: MouseEventInit = {}) => {
    for (const type of ['mousedown', 'mouseup']) inner.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...over }))
  }
  return { host, look, open, links, ask, at, press, reported, modes, lines, show: (t: typeof A | null) => void (at0.drawn = t) }
}
const click = (over: MouseEventInit = {}) => new MouseEvent('mouseup', over)

it('asks the daemon once the pointer rests, and links what is a file', async () => {
  const t = setup(['see src/a.ts:12 and b/no.ts'], { 'src/a.ts': 'web/src/a.ts' })
  const got = await t.ask(1)
  expect(t.look).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(REST_MS)
  const [link, ...more] = got.mock.calls[0]![0]!
  expect(more).toEqual([])
  expect(link!.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 15, y: 1 } })
  link!.activate(click(), link!.text)
  expect(t.open).toHaveBeenCalledWith('web/src/a.ts', 12)
  // The same row again is known.
  await t.at(1)
  expect(t.look).toHaveBeenCalledTimes(1)
})

it('asks nothing for a pointer that only passes, nor of text without a path', async () => {
  const t = setup(['src/a.ts', '', 'plain words', '', 'src/b.ts'], { 'src/b.ts': 'src/b.ts' })
  const passed = await t.ask(1)
  const plain = await t.ask(3)
  expect(plain).toHaveBeenCalledWith(undefined)
  expect(await t.at(5)).toHaveLength(1)
  expect(passed).not.toHaveBeenCalled()
  expect(t.look.mock.calls).toEqual([[1, ['src/b.ts']]])
})

it('a click is not a selection’s, another button’s or on text that changed', async () => {
  const t = setup(['src/a.ts'], { 'src/a.ts': 'src/a.ts' })
  const [link] = await t.at(1)
  for (const no of [{ button: 1 }, { shiftKey: true }, { altKey: true }, { ctrlKey: true }]) link!.activate(click(no), '')
  t.lines[0] = 'src/b.ts'
  link!.activate(click(), '')
  expect(t.open).not.toHaveBeenCalled()
})

it.each([true, false])('where the program takes the mouse, only the key makes a click the person’s (mac: %s)', async (mac) => {
  const t = setup(['src/a.ts'], { 'src/a.ts': 'src/a.ts' }, mac)
  t.modes.mouseTrackingMode = 'any'
  const [link] = await t.at(1)
  const key = mac ? { metaKey: true } : { ctrlKey: true }
  t.press(key)
  expect(t.reported).toHaveBeenCalledTimes(1)
  link!.hover!(click(), '')
  expect(t.host.title).toContain(mac ? '⌘-click' : 'Ctrl+click')
  t.press()
  link!.activate(click(), '')
  expect(t.reported).toHaveBeenCalledTimes(2)
  expect(t.open).not.toHaveBeenCalled()
  t.press(key)
  expect(t.reported).toHaveBeenCalledTimes(2)
  expect(t.open).toHaveBeenCalledTimes(1)
  link!.leave!(click(), '')
  expect(t.host.title).toBe('')
  t.press(key)
  expect(t.open).toHaveBeenCalledTimes(1)
})

it('has no links when the daemon refuses', async () => {
  const t = setup(['src/a.ts'], {})
  t.look.mockRejectedValue(new Error('limited'))
  expect(await t.at(1)).toEqual([])
})

const press = async (link: ILink | undefined) => {
  link!.activate(click(), '')
  await vi.advanceTimersByTimeAsync(0)
}

describe('one view that shows two terminals in turn', () => {
  const WORD = 'src/index.ts'
  /** The same word is another file in each: of two folders, or of two projects. */
  const FILES: Record<number, string> = { 1: 'pkg-a/src/index.ts', 2: 'pkg-b/src/index.ts' }
  const two = () => {
    const t = setup([WORD], {})
    t.look.mockImplementation(async (terminal, words) => words.map(() => FILES[terminal] ?? null))
    return t
  }
  it('a word is looked for in the one shown, however lately it was in the other', async () => {
    const t = two()
    await press((await t.at(1))[0])
    t.show(B)
    await press((await t.at(1))[0])
    // Run again: its folder may be another.
    t.show({ ...B, run: 2 })
    await t.at(1)
    expect(t.open.mock.calls).toEqual([['pkg-a/src/index.ts', undefined], ['pkg-b/src/index.ts', undefined]])
    expect(t.look.mock.calls.map(([terminal]) => terminal)).toEqual([1, 2, 2])
  })

  it('while the switch waits, the text of the one before has no links, and nothing is asked', async () => {
    const t = two()
    const [link] = await t.at(1)
    t.show(null)
    await press(link)
    expect(await t.at(1)).toEqual([])
    expect(t.open).not.toHaveBeenCalled()
    expect(t.look).toHaveBeenCalledTimes(1)
  })

  it('an answer that comes after the switch is nobody’s', async () => {
    const t = two()
    let answer!: (files: string[]) => void
    t.look.mockImplementationOnce(() => new Promise((ok) => (answer = ok)))
    const got = await t.ask(1)
    await vi.advanceTimersByTimeAsync(REST_MS)
    t.show(B)
    answer(['pkg-a/src/index.ts'])
    await vi.advanceTimersByTimeAsync(0)
    expect(got.mock.calls).toEqual([[undefined]])
    await press((await t.at(1))[0])
    expect(t.open.mock.calls).toEqual([['pkg-b/src/index.ts', undefined]])
  })

  it('a link xterm.js kept from the one before opens the file of the one shown, or nothing', async () => {
    const t = two()
    const [link] = await t.at(1)
    t.show(B)
    await press(link)
    expect(t.open.mock.calls).toEqual([['pkg-b/src/index.ts', undefined]])
    t.show({ terminal: 3, run: 1 })
    await press(link)
    expect(t.open).toHaveBeenCalledTimes(1)
  })
})

it('asks one thing at a time, over all views: a disk that does not answer holds one question, and the latest is next', async () => {
  const session = {}
  const one = setup(['src/a.ts', '', 'src/b.ts', '', 'src/c.ts'], {}, true, session)
  const other = setup(['src/d.ts'], { 'src/d.ts': 'src/d.ts' }, true, session)
  let answer!: () => void
  one.look.mockImplementationOnce(() => new Promise((_ok, no) => (answer = () => no(new Error('timeout')))))
  for (const row of [1, 3, 5]) await one.at(row)
  const got = await other.ask(1)
  await vi.advanceTimersByTimeAsync(REST_MS)
  expect(one.look.mock.calls).toEqual([[1, ['src/a.ts']]])
  expect(other.look).not.toHaveBeenCalled()
  answer()
  await vi.advanceTimersByTimeAsync(0)
  expect(got.mock.calls[0]![0]).toHaveLength(1)
  expect(one.look).toHaveBeenCalledTimes(1)
})

it('a path that wraps before a wide character is one link', async () => {
  // As xterm.js has them in 10 columns: the wide one did not fit in the last cell, which stays empty.
  const rows = ['docs/abcd', '日本.md'].map((chars, y) => {
    const cells = [...chars].flatMap((c) => (c > '\u2e80' ? [{ c, w: 2 }, { c: '', w: 0 }] : [{ c, w: 1 }]))
    return { length: 10, isWrapped: y > 0, getCell: (x: number) => ({ getWidth: () => cells[x]?.w ?? 1, getChars: () => cells[x]?.c ?? '' }) }
  })
  let provider: ILinkProvider | null = null
  const term = {
    cols: 10,
    modes: { mouseTrackingMode: 'none' },
    buffer: { active: { length: 2, getLine: (y: number) => rows[y] } },
    registerLinkProvider: (p: ILinkProvider) => ((provider = p), { dispose: () => {} }),
  } as unknown as Terminal
  const look = vi.fn(async (_terminal: number, words: string[]) => words)
  linkPaths(term, document.createElement('div'), { look, open: () => {}, drawn: () => A, asks: {} }, true)
  for (const y of [1, 2]) {
    const got = vi.fn<(l: ILink[] | undefined) => void>()
    provider!.provideLinks(y, got)
    await vi.advanceTimersByTimeAsync(REST_MS)
    expect(got.mock.calls[0]![0]!.map((l) => [l.text, l.range])).toEqual([['docs/abcd日本.md', { start: { x: 1, y: 1 }, end: { x: 7, y: 2 } }]])
  }
})
