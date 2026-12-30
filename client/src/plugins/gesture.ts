// Whether the person just acted (a click or a key press) in this window or in a frame inside it: the client's own
// reading of `navigator.userActivation`, stamped on what a page sends. A page never says it for itself: a click inside
// a frame also activates the window that holds it, so the window can tell.

export type Activation = Pick<Navigator, 'userActivation'>

export function gesture(nav: Activation | undefined = globalThis.navigator): boolean {
  return nav?.userActivation?.isActive ?? false
}

/** The longest an act activates a window, in ms (5 s in Chromium, WebKit and Firefox). */
export const ACTIVE_MS = 5000

/** For how long after an act in a page something may still come of it from its backend: as long as a click may be handed on (ADR 0063). */
const COMES_MS = 2000
/** How soon after the keys went to a page an act from before is used up, where that cannot be at once. */
const SETTLES_MS = 500

/**
 * The person's acts in this window's pages, counted. One act is good for one thing (one file, one question), however many
 * messages a page posts for it: the daemon goes by the number. The browser says "active" for seconds after an act, and says
 * nothing when the next one comes. So what an act brought about uses up the browser's word too (`came`), and "active" after
 * that is a new act. Typing counts the same way: until something came of it, all of it is one act.
 */
export class Acts {
  #n = 0
  #spent = true
  /** The last act that went to something this window does by itself. */
  #taken = 0
  /** The last act that a page's message went with. */
  #sent = 0
  /** When a page last sent something while the person was active there. */
  #at = -Infinity
  /** The person's last press was on core's own control: the act that the browser speaks of then is no page's. */
  #own = false
  /** When that was. */
  #ownAt = -Infinity
  /** The last act that a page asked for a link in the browser with, and when. */
  #opened = 0
  #openedAt = -Infinity
  /** The last act before this window gave a page the keys: no link is followed for it, nor for an older one. `#goneWas`: the one of
   * the time before. */
  #gone = 0
  #goneWas = 0
  /** Since when a page has the keys while the browser still speaks of what the person did before; null: it does not. */
  #gaveAt: number | null = null
  #settles: ReturnType<typeof setTimeout> | undefined
  readonly #nav: Activation | undefined

  constructor(nav?: Activation) {
    this.#nav = nav
  }

  /** When the person was last seen to act in a page, by `performance.now()`. */
  get at(): number {
    return this.#at
  }

  /** The act a page's message belongs to. `active`: the person acted in that page, by the browser's word. `last`: nothing
   * that comes of the message asks the browser for the act, so its word is used up here: then two acts that come faster
   * than the daemon answers are two. */
  of(active: boolean, last = false, now = performance.now()): number | undefined {
    const n = this.#count(active, now)
    if (n !== undefined) this.#sent = n
    if (active && last) this.spend()
    return n
  }

  /** The person pressed in a page, by the browser's word: what the page sends for it comes when the press ends. */
  pressed(now = performance.now()): void {
    this.#count(true, now)
  }

  /** The person pressed a control of core's that goes to a plugin (its button, its row in the palette): no page counts it. */
  own(now = performance.now()): void {
    this.#own = true
    this.#ownAt = now
  }

  /** Something may still come of the last act: a link that a plugin's backend opens for it needs the browser's word then. */
  waits(now = performance.now()): boolean {
    if (this.#own) return now - this.#ownAt <= ACTIVE_MS
    return !this.#spent && this.#sent === this.#n && now - this.#at <= COMES_MS
  }

  #count(active: boolean, now: number): number | undefined {
    const late = now - this.#at > ACTIVE_MS
    if (!active) return late || this.#n === 0 ? undefined : this.#n
    this.#own = false
    if (this.#spent || late) this.#n++
    this.#spent = false
    this.#at = now
    return this.#n
  }

  /** The person's last act, for something this window does by itself: true once for each act. `asks`: what comes of it asks the
   * browser for the act as well, so its word is left for that; whoever does it calls `spend` after. */
  take(active: boolean, now = performance.now(), asks = false): boolean {
    const n = this.of(active, false, now)
    if (n === undefined || n === this.#taken) return false
    this.#taken = n
    if (!asks) this.spend()
    return true
  }

  /** The act a page's ask for a link in the browser goes with; `good`: a link followed in the page has not had it. */
  opens(active: boolean, now = performance.now()): { act: number | undefined; good: boolean } {
    const act = this.of(active, false, now)
    const good = active && act !== this.#taken
    if (good) [this.#opened, this.#openedAt] = [act!, now]
    return { act, good }
  }

  /** `take` for a link followed in a page, or a picture saved for it: only for an act made in a page since it has the keys, and
   * for none that the page asked for a link in the browser with. */
  follow(active: boolean, asks = false, now = performance.now()): boolean {
    if (this.#gaveAt !== null) return false
    const n = this.#count(active, now)
    if (n === undefined || n <= this.#gone || (n === this.#opened && now - this.#openedAt <= COMES_MS)) return false
    return this.take(active, now, asks)
  }

  /**
   * This window gives a page the keys. The browser goes on to speak of the person's act that brought them, a click on a tab, for
   * seconds, and it is none in that page. Used up at once (`now`), so that their next click there counts at once; or a moment later,
   * where the act may still be of use: a press in the page that had the keys, or an answer in a dialog that opens something. Until
   * then no page follows a link. `has`: whether the page has the keys still.
   */
  gave(atOnce: boolean, has: () => boolean): void {
    clearTimeout(this.#settles)
    this.#goneWas = this.#gone
    this.#gone = this.#n
    this.#gaveAt = null
    if (atOnce && !this.waits()) this.spend()
    if (!gesture(this.#nav)) return
    this.#gaveAt = performance.now()
    const settle = () => {
      if (this.#gaveAt === null) return
      const now = performance.now()
      if (!gesture(this.#nav) || now - this.#gaveAt > ACTIVE_MS) return this.#settled()
      // Not what the person does elsewhere by now, nor what a page is busy with.
      if (has() && !this.waits(now) && now - this.#at > SETTLES_MS) this.spend()
      if (this.#gaveAt !== null) this.#settles = setTimeout(settle, SETTLES_MS)
    }
    this.#settles = setTimeout(settle, SETTLES_MS)
  }

  /** The keys go back to the page that `gave` took them from: the person pressed there. */
  gaveBack(): void {
    clearTimeout(this.#settles)
    this.#gaveAt = null
    this.#gone = this.#goneWas
  }

  /** Whatever a page counted since is of the act from before. */
  #settled(): void {
    if (this.#gaveAt === null) return
    this.#gaveAt = null
    this.#gone = this.#n
  }

  /** Something came of the last act. Not to be said before that is done: the system's own doors (a link, the desktop app) ask
   * the browser for the act as well. */
  came(): void {
    // Used up already, or the person pressed again since: what the browser says now is of that other act, whose message is
    // on its way (a double click's second one). Where the last press was on core's own control, it is that one's.
    if (!this.#own && (this.#spent || this.#sent !== this.#n)) return
    this.#own = false
    this.#taken = this.#n
    this.spend()
  }

  /** What the person did just now is for no page. */
  spend(): void {
    // Asking for a picker uses the act up in every engine, and a text field has none to show. In an engine where it does not,
    // the act stays the old one: agentloft asks once more than it had to.
    try {
      document.createElement('input').showPicker()
    } catch {
      // Not active, or no such call.
    }
    this.#spent = !gesture(this.#nav)
    if (this.#spent) this.#settled()
  }
}

/** This window's. */
export const acts = new Acts()
