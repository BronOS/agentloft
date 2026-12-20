// The one thing the window says aloud on its own: a tab that comes to need the person. Said once, after a short
// pause that gathers tabs coming close together, into the window's one polite live region.

/** How long the window waits before it speaks, so a burst becomes one sentence. */
export const NEEDS_YOU_PAUSE_MS = 1500

export function sayNeeds(titles: readonly string[]): string {
  const list = titles.length > 1 ? `${titles.slice(0, -1).join(', ')} and ${titles.at(-1)}` : (titles[0] ?? '')
  return `${list} ${titles.length > 1 ? 'need' : 'needs'} you`
}

export interface NeedsTab {
  terminal: number
  title: string
  needs: boolean
}

export class NeedsYouWatch {
  #say: (text: string) => void
  #known: Map<number, boolean> | null = null
  #pending = new Map<number, string>()
  #timer: ReturnType<typeof setTimeout> | null = null

  constructor(say: (text: string) => void) {
    this.#say = say
  }

  /** The tabs as they are now. The first call only learns them: what needed the person before is not news. */
  update(tabs: readonly NeedsTab[]): void {
    // An empty list is a window between two models (a reconnect), not every tab closing: it is never learnt, so the
    // tabs coming back are not news.
    if (!tabs.length) return
    const known = this.#known
    this.#known = new Map(tabs.map((t) => [t.terminal, t.needs]))
    if (!known) return
    for (const t of tabs) {
      if (t.needs && !known.get(t.terminal)) this.#pending.set(t.terminal, t.title)
      if (!t.needs) this.#pending.delete(t.terminal)
    }
    for (const id of this.#pending.keys()) if (!this.#known.has(id)) this.#pending.delete(id)
    if (this.#pending.size && !this.#timer) this.#timer = setTimeout(() => this.#flush(), NEEDS_YOU_PAUSE_MS)
  }

  /** The connection dropped: the next tabs seen are learnt again, not news. */
  reset(): void {
    this.close()
    this.#known = null
  }

  close(): void {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    this.#pending.clear()
  }

  #flush(): void {
    this.#timer = null
    if (!this.#pending.size) return
    const titles = [...this.#pending.values()]
    this.#pending.clear()
    this.#say(sayNeeds(titles))
  }
}
