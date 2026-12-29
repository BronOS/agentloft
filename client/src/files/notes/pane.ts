// What a file's pane adds to its notes: the file is on the disk before they go, and leaves its overlay after.

import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { hideOverlays } from '../../main/Overlays.tsx'
import type { SubjectPane } from '../../notes/subject.ts'
import { toast } from '../../ui/toast.tsx'
import type { Documents } from '../documents.ts'
import { parts } from '../names.ts'

/** How often the page is asked for its text before a send is given up: some 3 s in all. */
const HAND_OVERS = 10

/** `close` closes the file; it hears whether the file is on show. */
export const filePane = (f: FileInfo, docs: Documents, close: (shown: boolean) => void): SubjectPane => ({
  project: f.project,
  from: f.openedBy,
  on: { file: f.id },
  // The agent reads the file from the disk, so it is there as the person sees it; and its page also says first where the
  // notes are now.
  before: async () => {
    // Each try waits a moment by itself: a busy computer's page may need a few.
    let given = false
    // oxlint-disable-next-line no-await-in-loop
    for (let i = 0; i < HAND_OVERS && !given; i++) given = await docs.passing(f)
    if (!given) return 'The page of the file has not handed over its text yet. Try again in a moment.'
    const doc = docs.view(f)
    return doc && (doc.unsaved || doc.conflict) ? 'What you typed in the file could not be saved.' : null
  },
  after: (shown) => {
    close(shown)
    if (shown) hideOverlays()
  },
})

/** Said as the file goes out of its overlay with notes that were not sent. */
export function saysKept(n: number, path: string, how: 'closed' | 'tab'): void {
  if (!n) return
  const notes = n === 1 ? 'Your note is' : `Your ${n} notes are`
  toast(how === 'closed' ? `${notes} kept: open ${parts(path).name} again to go on` : `${notes} kept for the next time it is in an overlay`)
}
