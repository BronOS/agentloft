// Whether ending a room also closes the tabs opened for it: the person's last choice, kept in this browser for every
// room.

const KEY = 'agentloft.endRoomCloses'
const store = (): Storage | null => (typeof localStorage === 'undefined' ? null : localStorage)

/** The last choice; off until one was made. */
export function endCloses(): boolean {
  try {
    return store()?.getItem(KEY) === 'yes'
  } catch {
    return false
  }
}

export function saveEndCloses(closes: boolean): void {
  try {
    store()?.setItem(KEY, closes ? 'yes' : 'no')
  } catch {
    // Full or refused: it is asked with the box empty next time.
  }
}
