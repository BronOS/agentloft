// Whether a reply the backend announces is newer than the one the page shows: later, not only another turn.

/**
 * @param {{ at: string, turnId: string } | undefined} newer
 * @param {{ at: string, turnId: string } | null} shown
 */
export function isNewer(newer, shown) {
  if (!newer || typeof newer.at !== 'string') return false
  const at = Date.parse(newer.at)
  if (!Number.isFinite(at)) return false
  if (!shown) return true
  if (newer.turnId === shown.turnId) return false
  const was = Date.parse(shown.at)
  return !Number.isFinite(was) || at > was
}
