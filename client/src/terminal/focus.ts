// Which terminal of this window gets the keys: the only code that moves them. Keys move by a person's act here (a
// click, a pick, a key of the app); what another window or a program does leaves them where they are, or at most turns
// them off. A terminal that ends while it holds the keys hands them to the next one only when this window's person
// closed it, or its program ended by itself; closed from anywhere else, the keys stay off until a person's act.

export interface Focus {
  /** The terminal with the keys; null: none has them. */
  readonly terminal: number | null
  /** A person's act here gives `terminal` the keys. */
  take(terminal: number): void
  /** Whether the person has gone to a splitter since that act, whose keys move it: a view that takes the browser's focus
   * a frame later, or is made only then, leaves it there. Nothing but the person's own move puts the focus on one. */
  readonly onSplitter: boolean
  off(): void
  /** Marks a close asked here, before it is sent; the answer undoes the mark when the close is refused. */
  closing(terminal: number): () => void
  /**
   * `terminal` is gone or ended. `next`: what is shown in its place. `closed`: the tab state's (false: the program ended
   * by itself; true: something closed it; null: it went without an exit, as a stopped tab does).
   */
  ended(terminal: number, next: number | null, closed: boolean | null): void
  onChange(cb: () => void): () => void
}

export function createFocus(): Focus {
  let current: number | null = null
  /** What had the browser's focus at the last act. */
  let from: Element | null = null
  const marked = new Set<number>()
  const listeners = new Set<() => void>()
  const set = (t: number | null) => {
    current = t
    for (const l of listeners) l()
  }
  return {
    get terminal() {
      return current
    },
    take: (t) => {
      from = globalThis.document?.activeElement ?? null
      set(t)
    },
    get onSplitter() {
      const at = globalThis.document?.activeElement ?? null
      return at !== null && at !== from && at.matches('[role="separator"]')
    },
    off: () => set(null),
    closing(t) {
      marked.add(t)
      return () => void marked.delete(t)
    },
    ended(t, next, closed) {
      const here = marked.delete(t)
      // Only the terminal that held the keys passes them on; any other ending leaves them be.
      if (current !== t) return
      set(here || closed === false ? next : null)
    },
    onChange(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}

/**
 * Asked as a person does something here whose end comes later (a close, till the daemon answers): whether they have gone on
 * to another control by then. It keeps the browser's focus: the keys pressed there are for it. A dialog or a menu gives the
 * focus back to its opener as it closes, which is nobody's going on.
 */
export function wentOn(): () => boolean {
  const from = globalThis.document?.activeElement ?? null
  const passing = from?.closest('dialog, [popover]') != null
  return () => {
    const at = globalThis.document?.activeElement ?? null
    return !passing && at !== null && at !== document.body && at !== from
  }
}

/** This window's one focus. */
export const focus = createFocus()
