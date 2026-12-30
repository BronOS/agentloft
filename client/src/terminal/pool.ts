// WebGL contexts for the terminals on the page. A browser allows about 16 a page and, past that, kills the oldest
// for good; the pool keeps under that itself, so the app picks who draws without one. Past the cap, the least
// recently visible view gives its context up and draws with the DOM renderer; it takes one back when one is free
// again, or when it is seen again.

/** At most this many views draw with WebGL at once: eleven terminals on screen and room for one more. */
export const MAX_CONTEXTS = 12

/** What a view does with a context: `grant` makes one (false: it could not), `revoke` gives it up. */
export interface Holder {
  grant(): boolean
  revoke(): void
}

export interface Lease {
  /** This view draws with WebGL now. */
  readonly held: boolean
  /** The view is on screen: it is the last to give its context up, and takes one back if it has none. */
  seen(): void
  /** The browser took the context: the view draws with the DOM renderer until it is seen again. */
  lost(): void
  /** A new context in place of the one it has: a context can stop drawing without a word (nothing to do without one). */
  renew(): void
  /** The view is gone or hidden: its context, if any, is given up. */
  release(): void
}

export interface Pool {
  take(holder: Holder): Lease
  /** Contexts held and not released yet. */
  readonly live: number
}

interface Member {
  holder: Holder
  held: boolean
  /** Lost its context: it waits for its own `seen` before it tries again. */
  lost: boolean
  /** When it was last seen, by a counter: the larger, the more recent. */
  seen: number
}

export function createPool(max = MAX_CONTEXTS): Pool {
  const members = new Set<Member>()
  let clock = 0
  const live = () => [...members].filter((m) => m.held).length

  const grant = (m: Member) => {
    m.held = m.holder.grant()
  }
  /** Gives `m` a context, taking one from the least recently seen holder when all are in use. */
  const give = (m: Member) => {
    if (m.held) return
    if (live() >= max) {
      const oldest = [...members].filter((x) => x.held && x !== m).toSorted((a, b) => a.seen - b.seen)[0]
      if (!oldest || oldest.seen > m.seen) return
      oldest.held = false
      oldest.holder.revoke()
    }
    grant(m)
  }
  /** A context came free: the most recently seen view that waits for one takes it. */
  const refill = () => {
    while (live() < max) {
      const next = [...members].filter((x) => !x.held && !x.lost).toSorted((a, b) => b.seen - a.seen)[0]
      if (!next) return
      grant(next)
      // One that cannot make a context is not asked again until it is seen again.
      if (!next.held) next.lost = true
    }
  }

  return {
    get live() {
      return live()
    },
    take(holder) {
      const m: Member = { holder, held: false, lost: false, seen: ++clock }
      members.add(m)
      give(m)
      if (!m.held && live() < max) m.lost = true
      return {
        get held() {
          return m.held
        },
        seen() {
          if (!members.has(m)) return
          m.seen = ++clock
          m.lost = false
          give(m)
        },
        lost() {
          if (!members.has(m)) return
          m.held = false
          m.lost = true
          refill()
        },
        renew() {
          if (!members.has(m) || !m.held) return
          m.holder.revoke()
          grant(m)
          // Its place is free then, for a view that waits; this one asks again when it is seen.
          if (!m.held) this.lost()
        },
        release() {
          if (!members.delete(m)) return
          if (m.held) {
            m.held = false
            m.holder.revoke()
          }
          refill()
        },
      }
    },
  }
}

/** The page's one pool. */
export const pool = createPool()
