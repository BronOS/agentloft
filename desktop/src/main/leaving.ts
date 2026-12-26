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

/** The system dialog for a page that has the only copy of a text (`beforeunload`): the window is closing, or goes
 * elsewhere. The first button keeps it. */
export const LOSE_TEXT = {
  type: 'warning' as const,
  message: 'Lose the text that is not saved?',
  detail: 'Something you typed in a file is not saved, and there is no other copy of it.',
  buttons: ['Go back', 'Lose it'],
  defaultId: 0,
  cancelId: 0,
}

/** Electron's `will-prevent-unload`: the page stays unless the person says to lose the text. `stays`: whatever was
 * ending, a window or the app, does not go on. */
export function holding(event: { preventDefault(): void }, ask: () => number, stays: () => void): void {
  if (ask() === 1) event.preventDefault()
  else stays()
}

/** A changed port is another origin, where the pages' drafts are not: they save at the old one first. Changed again
 * meanwhile, the windows go to the port heard last. `at`: the port they are on; null once there is nothing to move. */
export function portMover(at: () => number | null, save: () => Promise<void>, move: (port: number) => void): (port: number) => void {
  let last = 0
  return (port) => {
    last = port
    if (port === at()) return
    void save().then(() => {
      const now = at()
      if (now !== null && now !== last) move(last)
    })
  }
}
