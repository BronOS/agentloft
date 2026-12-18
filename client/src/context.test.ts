import { describe, expect, it } from 'vitest'
import { why } from './context.ts'

describe('a failure’s words, as shown', () => {
  it('are plain text on one line: what could pose as something else goes', { timeout: 2000 }, () => {
    // A plugin's thrown error with terminal escapes (a window title, colour), line breaks and bidi controls.
    expect(why(new Error('X\x1b]0;PWNED-TITLE\x07\x1b[31mRED'))).toBe('X]0;PWNED-TITLE[31mRED')
    expect(why(new Error('first\n\n  second\tthird'))).toBe('first second third')
    expect(why(new Error('pay ‮gnp.exe‬ now'))).toBe('pay gnp.exe now')
    expect(why(new Error('zero​width \u{E0041}tag'))).toBe('zerowidth tag')
    // Every script and emoji stays, an emoji's joiner included; marks piled past four go.
    expect(why(new Error('Сборка ✅ \u{1F468}‍\u{1F469}'))).toBe('Сборка ✅ \u{1F468}‍\u{1F469}')
    expect(why(new Error(`e${'́'.repeat(20)}`))).toBe(`e${'́'.repeat(4)}`)
    // The kind prefix an Error's text starts with goes, as before.
    expect(why(new Error('refused: no such plugin'))).toBe('no such plugin')
    expect(why('plain string')).toBe('plain string')
  })

  it('are at most 300 characters, cut with an ellipsis', { timeout: 2000 }, () => {
    const long = why(new Error('a'.repeat(4 * 1024 * 1024)))
    expect(Array.from(long)).toHaveLength(300)
    expect(long.endsWith('…')).toBe(true)
    // Cut by characters, never inside an emoji.
    const emoji = why(new Error('\u{1F600}'.repeat(400)))
    expect(Array.from(emoji)).toHaveLength(300)
    expect(emoji).toBe(`${'\u{1F600}'.repeat(299)}…`)
  })
})
