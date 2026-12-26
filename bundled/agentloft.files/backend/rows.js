// A folder's entries as the tree shows them: what is left out, their order, and what of them is new.

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Git's own folder, and what a save writes beside a file for a moment. */
export const hidden = (name) => name === '.git' || /^\.al-[0-9a-f]{16}\.tmp$/.test(name)

/** Folders first, then by name as a person reads it: 2 before 10. */
export function ordered(entries) {
  const byName = (a, b) => collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return entries.filter((e) => !hidden(e.name)).sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || byName(a, b))
}

/** As the page gets them: `[name, 1 for a folder, 1 when git ignores it]`. */
export const packed = (entries) => entries.map((e) => [e.name, e.kind === 'dir' ? 1 : 0, e.ignored ? 1 : 0])

/** More than this at once is another branch or an unpacked archive, not something to point at. */
const MOST_FRESH = 50

/** The names that were not there before. */
export function fresh(before, now) {
  const names = now.filter((e) => !before.has(e.name)).map((e) => e.name)
  return names.length > MOST_FRESH ? [] : names
}

/** The rows in pieces a message can carry, which is 1 MiB at most. There is always one. */
export function pieces(rows, budget = 500_000) {
  const out = [[]]
  let size = 0
  for (const row of rows) {
    // A character is up to three bytes, or six where JSON writes it as an escape.
    const own = row[0].length * 6 + 12
    if (size + own > budget && size > 0) {
      out.push([])
      size = 0
    }
    out.at(-1).push(row)
    size += own
  }
  return out
}
