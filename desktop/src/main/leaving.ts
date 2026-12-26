// Before a window goes, its page saves what the person typed in it (docs/design/020-files §5). Only a page that said it
// keeps such text is asked, so every other window closes at once, and no page holds one for longer than two seconds: what
// it could not save by then it has kept as a draft in its own storage.

import { EVENTS } from './ipc.ts'
import { within } from './quit.ts'

/** How long a window waits for its page. */
export const SAVE_MS = 2000

/** The part of a window's `webContents` this needs. */
export interface Page {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string): void
}

export function leaving(ms = SAVE_MS) {
  const keeps = new Map<number, Page>()
  const asked = new Map<number, { saved: () => void; done: Promise<void> }>()

  /** Null for a page with nothing to save; else done once it has saved, or at the deadline. Asked twice, it is asked once. */
  function ask(id: number): Promise<void> | null {
    const under = asked.get(id)
    if (under) return under.done
    const page = keeps.get(id)
    if (!page || page.isDestroyed()) return null
    let saved!: () => void
    const answer = new Promise<void>((r) => (saved = r))
    const done = within(answer, ms).then(() => void asked.delete(id))
    asked.set(id, { saved, done })
    page.send(EVENTS.leaving)
    return done
  }

  return {
    /** The page keeps typed text, or may. */
    keeps: (page: Page) => void keeps.set(page.id, page),
    /** It has saved, or kept, all it has. */
    saved: (id: number) => asked.get(id)?.saved(),
    /** Its document is gone: another page is in the window, or none. */
    gone(id: number) {
      keeps.delete(id)
      asked.get(id)?.saved()
    },
    ask,
    all: async () => void (await Promise.all([...keeps.keys()].map(ask))),
  }
}
