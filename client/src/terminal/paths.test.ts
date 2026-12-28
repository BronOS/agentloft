import { describe, expect, it } from 'vitest'
import { candidates, chosen, words, type Row } from './paths.ts'

/** A row as xterm draws it: one cell a unit, two for those in `wide`. */
function row(text: string, wrapped = false, wide = ''): Row {
  const [from, to]: [number[], number[]] = [[], []]
  let x = 0
  for (const c of text) {
    const w = wide.includes(c) ? 2 : 1
    for (let i = 0; i < c.length; i++) {
      from.push(x)
      to.push(x + w - 1)
    }
    x += w
  }
  return { text, from, to, wrapped }
}

const files = ['src/a.ts', 'docs/my notes.md', 'src/app/[id]/page.tsx', 'src/(group)/x.ts', '/tmp/x/plan.md', 'Makefile', 'x.py', 'src/very/long/path/to/some/file.rs', '~/notes/a.md', '.gitignore', 'a b.txt']

/** The links of a row, as the daemon with `files` would have them. */
const links = (rows: readonly Row[], at = 0) =>
  chosen(candidates(rows, at).filter((c) => files.includes(c.path))).map((c) => [c.path + (c.line ? `:${c.line}` : ''), c.span.start, c.span.end])
const of = (text: string) => links([row(text)]).map((l) => l[0])

describe('the paths of one row', () => {
  it.each([
    ['src/a.ts', 'src/a.ts'],
    ['error in src/a.ts:12:5: no such thing', 'src/a.ts:12'],
    ['src/a.ts:12-34', 'src/a.ts:12'],
    ['src/a.ts(12,5): error TS1', 'src/a.ts:12'],
    ['src/a.ts(12)', 'src/a.ts:12'],
    ['see src/a.ts#L12-L14.', 'src/a.ts:12'],
    ['src/a.ts:12:const x = 1', 'src/a.ts:12'],
    ['(see `src/a.ts`)', 'src/a.ts'],
    ['"src/a.ts",', 'src/a.ts'],
    ['⏺ Update(src/a.ts)', 'src/a.ts'],
    ['Read(src/a.ts:12)', 'src/a.ts:12'],
    ['--file=src/a.ts', 'src/a.ts'],
    ['[src/a.ts]', 'src/a.ts'],
    ['@src/a.ts', 'src/a.ts'],
    ['+++ b/src/a.ts', 'src/a.ts'],
    ['Write(docs/my notes.md)', 'docs/my notes.md'],
    ['open "docs/my notes.md:3" now', 'docs/my notes.md:3'],
    ['cat docs/my\\ notes.md', 'docs/my notes.md'],
    ['drwx   docs/my notes.md   3 KB', 'docs/my notes.md'],
    ['src/app/[id]/page.tsx:7', 'src/app/[id]/page.tsx:7'],
    ['src/(group)/x.ts', 'src/(group)/x.ts'],
    ['file:///tmp/x/plan.md', '/tmp/x/plan.md'],
    ['~/notes/a.md', '~/notes/a.md'],
    ['  File "x.py", line 41, in f', 'x.py:41'],
    ['│ src/a.ts │', 'src/a.ts'],
    ['modified: .gitignore', '.gitignore'],
    ['make -f Makefile', 'Makefile'],
  ])('%s', (text, want) => expect(of(text)).toEqual([want]))

  it('has several', () => expect(of('src/a.ts:1, src/a.ts:2 and Makefile')).toEqual(['src/a.ts:1', 'src/a.ts:2', 'Makefile']))

  it('underlines the path with its place, and nothing around it', () => {
    expect(links([row('in (src/a.ts:12), then')])).toEqual([['src/a.ts:12', [0, 4], [0, 14]]])
  })

  it('counts wide characters as two cells', () => {
    expect(links([row('看看 src/a.ts', false, '看')])).toEqual([['src/a.ts', [0, 5], [0, 12]]])
  })

  it('asks nothing of what is no path', () => {
    for (const text of ['https://example.com/src/a.ts?x=/b', 'version 1.2.3', '--- ... ---', 'just some words', '12:30:01', '$ ']) expect(words(text).map((w) => w.path), text).toEqual([])
  })
})

describe('a path over two rows', () => {
  const path = 'src/very/long/path/to/some/file.rs'

  it('is one link when the terminal wrapped it, from either row', () => {
    const rows = [row(`at ${path.slice(0, 17)}`), row(`${path.slice(17)}:9 end`, true)]
    const want = [[`${path}:9`, [0, 3], [1, 18]]]
    expect(links(rows, 0)).toEqual(want)
    expect(links(rows, 1)).toEqual(want)
  })

  it('is a link in each row when the program broke it, frame and indent left out', () => {
    const rows = [row(`│ ⏺ ${path.slice(0, 14)} │`), row(`│   ${path.slice(14, 24)} │`), row(`│   ${path.slice(24)}:9 ok │`), row('│ more │')]
    expect(links(rows, 0)).toEqual([[`${path}:9`, [0, 4], [0, 17]]])
    expect(links(rows, 1)).toEqual([[`${path}:9`, [1, 4], [1, 13]]])
    expect(links(rows, 2)).toEqual([[`${path}:9`, [2, 4], [2, 15]]])
    expect(links(rows, 3)).toEqual([])
  })

  it('does not run on over a row that ends with words', () => {
    expect(links([row('src/'), row('some words a.ts')], 0)).toEqual([])
  })
})

it('takes off what is around a word, in any order, and only what is not opened in it', () => {
  for (const [text, path] of [['<[((src/a.ts)))]>,', 'src/a.ts'], ['(((src/a(b).ts))', 'src/a(b).ts'], ['[src/[id].ts].', 'src/[id].ts']] as const) expect(words(text)[0]?.path).toBe(path)
})

it('stays quick on a screen full of brackets: it runs as the person types beside it', () => {
  const rows = Array.from({ length: 49 }, (_, y) => row(`${'['.repeat(1000)} `.repeat(10).slice(y * 200, y * 200 + 200), y > 0))
  candidates(rows, 24)
  const started = performance.now()
  for (let i = 0; i < 20; i++) candidates(rows, 24)
  expect((performance.now() - started) / 20).toBeLessThan(30)
})

it('stays small and quick on a row of junk', () => {
  const junk = 'a/b.c:1:2('.repeat(400)
  const started = performance.now()
  for (const text of [junk, '"'.repeat(4000), '\\ '.repeat(2000), '(a b'.repeat(1000), 'x '.repeat(2000), '['.repeat(4000)]) candidates([row(text)], 0)
  expect(performance.now() - started).toBeLessThan(1000)
})
