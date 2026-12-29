// Whether the work on a text grows as the text does.
import assert from 'node:assert/strict'

/**
 * The work grows as the text does: four times the text takes about four times as long, and not sixteen as with a pattern that goes
 * back and forth. The best of a few runs of each, so that a busy computer is no matter.
 * @param {(n: number) => any} make a text of about n characters @param {(text: any) => unknown} work
 */
export function grows(make, work, n = 8_000) {
  const took = (size) => {
    const text = make(size)
    let best = Infinity
    for (let run = 0; run < 3; run++) {
      const at = performance.now()
      work(text)
      best = Math.min(best, performance.now() - at)
    }
    return best
  }
  // Compiled first, and below what the clock can tell nothing is said.
  took(n)
  for (let tries = 1; ; tries++) {
    const [small, large] = [Math.max(took(n), 0.2), took(4 * n)]
    if (large < small * 9) return
    if (tries === 4) assert.fail(`${work}: ${small.toFixed(1)} ms, and ${large.toFixed(1)} ms for four times as much`)
  }
}
/** All that makes one of these patterns or loops go back and forth, and mixtures of them. */
export const RUNS = [' ', '\t', '\n', '\r', ' \n', '\n ', '\u00a0', '\u200c', '\u200b', '\ud83c', 'a\u200c', 'x ', '&', '&#', '&#x', '&#x1', '&a', '&amp', '=?', '?=', '?= ', '=?a?q?', '=?a?q?=', '<', '>', '<>', '<!--', '-->', '</', '</p', '<p ', '<p>', "<a b='", '<a b="', '<a b=\'"', '<script>', '<svg>', '<title>', '<div>', '"', '\\', '\\"', '(', ')', '()', '((a', ',', '<,', ',a@b.c', 'a@', '@', '<a@b.c>', '-', '=']
export const long = (part) => (n) => part.repeat(Math.ceil(n / part.length))
