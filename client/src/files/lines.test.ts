import { describe, expect, it } from 'vitest'
import { differing } from './lines.ts'

const marks = (a: string, b: string) => {
  const [x, y] = [a.split(''), b.split('')]
  const [inA, inB] = differing(x, y)
  return [x.filter((_, i) => inA[i]).join(''), y.filter((_, i) => inB[i]).join('')]
}

describe('the lines that differ', () => {
  it.each([
    ['abc', 'abc', '', ''],
    ['abc', 'axc', 'b', 'x'],
    ['abc', 'ac', 'b', ''],
    ['', 'ab', '', 'ab'],
    ['xaby', 'xbay', 'a', 'a'],
  ])('%s and %s', (a, b, inA, inB) => expect(marks(a, b)).toEqual([inA, inB]))

  it('two long texts with nothing in common take no time', () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `a${i}`)
    const [inA, inB] = differing(a, ['b', ...a.slice(1, 40_000), 'c'])
    expect([inA[0], inA[1], inB[0]]).toEqual([true, false, true])
  })
})
