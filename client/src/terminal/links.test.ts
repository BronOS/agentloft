import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linkPaths, REST_MS } from './links.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const line = (s: string) => ({ length: 80, isWrapped: false, getCell: (x: number) => ({ getWidth: () => 1, getChars: () => s[x] ?? '' }) })

function setup(text: string[], files: Record<string, string>, mac = true) {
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
  const look = vi.fn(async (words: string[]) => words.map((w) => files[w] ?? null))
  const open = vi.fn()
  const links = linkPaths(term, host, { look, open }, mac)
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
  return { host, look, open, links, ask, at, press, reported, modes, lines }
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
  expect(t.look.mock.calls).toEqual([[['src/b.ts']]])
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
