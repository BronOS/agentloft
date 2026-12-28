// Which lines of two texts differ, for a person to compare them.

/** The most work for one comparison, in pairs of lines: past it, a line counts as the other's when the other has it
 * anywhere. */
const MOST = 4_000_000

/** For each line of `a` and of `b`, whether the other text lacks it at that place. */
export function differing(a: readonly string[], b: readonly string[]): [boolean[], boolean[]] {
  let from = 0
  while (from < a.length && from < b.length && a[from] === b[from]) from++
  let cut = 0
  while (cut < a.length - from && cut < b.length - from && a[a.length - 1 - cut] === b[b.length - 1 - cut]) cut++
  const inA = a.map(() => false)
  const inB = b.map(() => false)
  const n = a.length - from - cut
  const m = b.length - from - cut
  if (n * m > MOST) {
    const [ofA, ofB] = [new Set(a.slice(from, from + n)), new Set(b.slice(from, from + m))]
    for (let i = from; i < from + n; i++) inA[i] = !ofB.has(a[i]!)
    for (let i = from; i < from + m; i++) inB[i] = !ofA.has(b[i]!)
    return [inA, inB]
  }
  // The longest common part, from the end: `len[i * w + j]` is that of what follows a[i] and b[j].
  const w = m + 1
  const len = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) len[i * w + j] = a[from + i] === b[from + j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!)
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[from + i] === b[from + j]) {
      i++
      j++
    } else if (j === m || (i < n && len[(i + 1) * w + j]! >= len[i * w + j + 1]!)) inA[from + i++] = true
    else inB[from + j++] = true
  }
  return [inA, inB]
}
