// Before a window goes, its page saves what the person typed in it (docs/design/020-files §5). Only a page that said it
// keeps such text is asked, so every other window closes at once, and no page holds one for longer than two seconds: what
// it could not save by then it has kept as a draft in its own storage, and where it could not do that either the person is
// asked before the only copy goes.

import { EVENTS } from './ipc.ts'
import { within } from './quit.ts'

/** How long a window waits for its page. */
export const SAVE_MS = 2000

/** The part of a window's `webContents` this needs. */
export interface Page {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, value?: unknown): void
}

export function leaving(ms = SAVE_MS) {
  const keeps = new Map<number, Page>()
  const asked = new Map<number, { saved: (only: boolean) => void; done: Promise<boolean>; drafts: boolean }>()

  /** Null for a page with nothing to save; else done once it has saved, or at the deadline: whether it says that it has the
   * only copy of a text. Asked twice, it is asked once. `drafts`: its storage goes too, so a draft there is no copy, and a page
   * that does not answer in time may have one. */
  function ask(id: number, drafts = false): Promise<boolean> | null {
    const under = asked.get(id)
    if (under) return drafts && !under.drafts ? under.done.then(() => ask(id, true) ?? false) : under.done
    const page = keeps.get(id)
    if (!page || page.isDestroyed()) return null
    let saved!: (only: boolean) => void
    let has = drafts
    const answer = new Promise<boolean>((r) => (saved = r)).then((only) => (has = only))
    const done = within(answer, ms).then(() => {
      asked.delete(id)
      return has
    })
    asked.set(id, { saved, done, drafts })
    page.send(EVENTS.leaving, drafts)
    return done
  }

  return {
    /** The page keeps typed text, or may. */
    keeps: (page: Page) => void keeps.set(page.id, page),
    /** The pages that said so. */
    pages: () => [...keeps.keys()],
    /** It has saved, or kept, all it could; `only`: something is nowhere else. */
    saved: (id: number, only: boolean) => asked.get(id)?.saved(only),
    /** Its document is gone: another page is in the window, or none. */
    gone(id: number) {
      keeps.delete(id)
      asked.get(id)?.saved(false)
    },
    ask,
    all: async () => void (await Promise.all([...keeps.keys()].map((id) => ask(id)))),
  }
}

/** Asks these pages to save, then the person about each that has the only copy of a text, one after another. Null: they go
 * back to one, and none goes; else the pages whose text they give up. `gave` hears of each of those at once, while the
 * person is still to be asked about the next. */
export async function mayGo(
  pages: readonly number[],
  ask: (id: number) => Promise<boolean> | null,
  lose: (id: number) => Promise<boolean>,
  gave: (id: number) => void = () => {},
): Promise<number[] | null> {
  const only = await Promise.all(pages.map((id) => ask(id) ?? false))
  const lost: number[] = []
  for (const [n, id] of pages.entries()) {
    if (!only[n]) continue
    // One question at a time.
    if (!(await lose(id))) return null
    lost.push(id)
    gave(id)
  }
  return lost
}

/** A window that goes for good. */
export interface Going {
  id: number
  hide(): void
  show(): void
}

/** Before windows go with all that their pages stored: `may` as {@link mayGo}, and once more when nobody can type in them any
 * more. What was typed after a page had answered, while the person was asked about another one, would be in nobody's
 * question. One whose text they give up goes out of sight at once: it is not asked again, so nothing more is typed in it.
 * False: they go back to one, and all are there again. */
export async function mayGoForGood(windows: readonly Going[], may: (ids: number[], gave: (id: number) => void) => Promise<boolean>): Promise<boolean> {
  const ids = windows.map((w) => w.id)
  const hidden = new Set<Going>()
  const hide = (which: readonly Going[]) => {
    for (const w of which) {
      hidden.add(w)
      w.hide()
    }
  }
  const gave = (id: number) => hide(windows.filter((w) => w.id === id))
  if (await may(ids, gave)) {
    hide(windows)
    if (await may(ids, gave)) {
      // One came up again with its question.
      hide(windows)
      return true
    }
  }
  for (const w of hidden) w.show()
  return false
}

/** The system dialog for a page that has the only copy of a text: the window is closing, or goes elsewhere. The first
 * button keeps it. */
export const LOSE_TEXT = {
  type: 'warning' as const,
  message: 'Lose the text that is not saved?',
  detail: 'Something you typed in a file is not saved, and there is no other copy of it.',
  buttons: ['Go back', 'Lose it'],
  defaultId: 0,
  cancelId: 0,
}

/** Electron's `will-prevent-unload`, for what nobody was asked about before (a reload, a page that did not answer): the
 * page stays unless the person says to lose the text. `stays`: whatever was ending, a window or the app, does not go on. */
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
