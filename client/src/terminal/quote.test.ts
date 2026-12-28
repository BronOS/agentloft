import { expect, it } from 'vitest'
import { quoted, typed } from './quote.ts'

// The daemon's own table (`a_path_is_one_word_and_types_nothing_unseen`): both type the same.
it.each([
  ['/tmp/a.png', '/tmp/a.png'],
  ['/tmp/Отчёт-1.md', '/tmp/Отчёт-1.md'],
  ['/tmp/my file.md', "'/tmp/my file.md'"],
  ["/tmp/it's $HOME `x`", String.raw`'/tmp/it'\''s $HOME ${'`x`'}'`],
  ['-rf', "'-rf'"],
  ['', "''"],
  ['/tmp/a\nb', String.raw`$'/tmp/a\012b'`],
  ["/tmp/\u001b[201~'\\", String.raw`$'/tmp/\033[201~\'\\'`],
  ['/tmp/a\u202e1', String.raw`$'/tmp/a\342\200\2561'`],
])('%j is typed as one word', (path, word) => {
  expect(quoted(path)).toBe(word)
  expect(quoted(path)).not.toMatch(/[\p{Cc}\p{Cf}]/u)
})

it('a space comes after each', () => expect(typed(['/a', '/b c'])).toBe("/a '/b c' "))
