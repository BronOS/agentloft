// How much of a text core draws. A browser stops a box at 33,554,432 px, so lines past that could not be reached, and a
// line of millions of characters stops WebKit for seconds. What is left out is said in the file's bar.

/** Room to spare under the box's limit at 19 px a line, also in a window zoomed in. */
export const MAX_LINES = 1_000_000
export const MAX_LINE_CHARS = 1_000_000

export interface ShownText {
  lines: string[]
  /** Lines after the last one here are left out. */
  moreLines: boolean
  /** What is left out, in words; null when nothing is. */
  cut: string | null
}

const num = new Intl.NumberFormat('en-US')

export function shownText(text: string, maxLines: number = MAX_LINES, maxChars: number = MAX_LINE_CHARS): ShownText {
  const lines = text.split(/\r\n|\r|\n/)
  const moreLines = lines.length > maxLines
  if (moreLines) lines.length = maxLines
  let long = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.length <= maxChars) continue
    lines[i] = `${lines[i]!.slice(0, maxChars)}…`
    long = true
  }
  const said = [...(moreLines ? [`Only the first ${num.format(maxLines)} lines`] : []), ...(long ? ['Long lines are cut short'] : [])]
  return { lines, moreLines, cut: said.join('. ') || null }
}
