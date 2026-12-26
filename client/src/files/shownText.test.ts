import { describe, expect, it } from 'vitest'
import { MAX_LINE_CHARS, MAX_LINES, shownText } from './shownText.ts'

describe('how much of a text is drawn', () => {
  it('all of it, when it fits', () => {
    expect(shownText('a\r\nbb\rc\n', 4, 2)).toEqual({ lines: ['a', 'bb', 'c', ''], moreLines: false, cut: null })
  })

  it('no more lines and no longer ones than can be reached, and it says so', () => {
    expect(shownText('a\nabcd\nc\nd', 3, 2)).toEqual({ lines: ['a', 'ab…', 'c'], moreLines: true, cut: 'Only the first 3 lines. Long lines are cut short' })
  })

  it('at 19 px a line the last one is inside a browser’s tallest box', () => {
    expect(MAX_LINES * 19).toBeLessThan(33_554_432)
    expect(MAX_LINE_CHARS).toBeGreaterThanOrEqual(1_000_000)
  })
})
