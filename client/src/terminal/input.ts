// A person's input on its way to the programs: one queue per terminal, so a paste one program will not read holds
// back that terminal only, and the owner of each key.

/** The daemon's limit on one `terminal.input`, in UTF-8 bytes. */
export const INPUT_MAX = 65_536

/** How long a piece the program's full queue refuses is tried again before the rest is given up, and how often. */
export const PATIENCE_MS = 3_000
const RETRY_MS = 100

/** Splits input into pieces of at most `max` UTF-8 bytes, never inside a character. */
export function inputPieces(data: string, max = INPUT_MAX): string[] {
  if (data.length * 3 <= max) return [data]
  const pieces: string[] = []
  let piece = ''
  let bytes = 0
  for (const ch of data) {
    const cp = ch.codePointAt(0)!
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + n > max) {
      pieces.push(piece)
      piece = ''
      bytes = 0
    }
    piece += ch
    bytes += n
  }
  if (piece) pieces.push(piece)
  return pieces
}

/** One key's worth of input: a character (of any length in UTF-8), or the escape sequence a key sends (an arrow, a
 * function key, Alt with a key). A paste is more: it arrives as one piece of input, not one call per key. */
export function oneKey(data: string): boolean {
  let n = 0
  for (const _ of data) if (++n > 1) break
  if (n === 1) return true
  return data.startsWith('\x1b') && data.length <= 8 && !data.includes('\x1b', 1)
}

/** What the person is told when input stops at a refused piece. */
export function cutShort(e: unknown, paste: boolean): string {
  const reason = e instanceof Error ? e.message.replace(/^\w+: /, '') : String(e)
  return `${paste ? 'Paste' : 'Typing'} cut short: ${reason}`
}

/** The daemon's refusal of input that would overfill the program's queue, told by its code. */
const full = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'inputFull'

const utf8 = new TextEncoder()

export interface InputDeps {
  call(terminal: number, data: string): Promise<unknown>
  /** Runs `fn` after `ms`; `now` reads the same clock. */
  later(fn: () => void, ms: number): void
  now(): number
}

export interface Input {
  /** `paste`: more than one key's worth arrived at once (by default, judged from `data` itself). */
  send(terminal: number, data: string, paste?: boolean): void
  /** A new connection: what waited for the old one is not sent on it. */
  reset(): void
  /** Input to `terminal` stopped short because its program would not read; `text` says so. */
  onCut(cb: (terminal: number, text: string) => void): () => void
}

type Piece = { data: string; bytes: number; paste: boolean; refused?: number }

/**
 * Input waiting to go, per terminal, in pieces of at most 64 KiB (the daemon's limit). One piece per terminal is in
 * flight at a time. A piece refused because the program's queue is full is tried again while the program is reading,
 * only slower than the page sends; refused for {@link PATIENCE_MS} in a row, it stops everything after it for that
 * terminal: the program gets the start of a long paste, never a start and an end with a gap. Keys typed meanwhile join
 * the last piece, so typing during a round trip costs no extra requests.
 */
export function createInput(deps: InputDeps): Input {
  const queues = new Map<number, { pieces: Piece[]; sending: boolean }>()
  const cuts = new Set<(terminal: number, text: string) => void>()
  /** Counts connections: an answer or a retry from an earlier one never touches the queues of a later one. */
  let generation = 0
  const queueOf = (terminal: number) => {
    let q = queues.get(terminal)
    if (!q) queues.set(terminal, (q = { pieces: [], sending: false }))
    return q
  }
  const pump = (terminal: number) => {
    const q = queueOf(terminal)
    const next = q.sending ? undefined : q.pieces.shift()
    if (!next) return
    q.sending = true
    const mine = generation
    const current = () => mine === generation
    deps.call(terminal, next.data).then(
      () => {
        if (!current()) return
        q.sending = false
        pump(terminal)
      },
      (e: unknown) => {
        if (!current()) return
        if (full(e) && deps.now() - (next.refused ??= deps.now()) < PATIENCE_MS) {
          deps.later(() => {
            if (!current()) return
            q.sending = false
            q.pieces.unshift(next)
            pump(terminal)
          }, RETRY_MS)
          return
        }
        q.sending = false
        // Nothing after a refused piece goes to that terminal: the program never gets input with a gap in it.
        const paste = q.pieces.reduce((p, x) => p || x.paste, next.paste)
        q.pieces.length = 0
        // Only a program that will not read is worth a word; other refusals (the program has ended) the tab's own
        // notice already explains. It says paste only when a paste was cut, not keys typed one at a time.
        if (full(e)) for (const cb of cuts) cb(terminal, cutShort(e, paste))
        else console.warn('terminal.input', e)
      },
    )
  }
  return {
    send(terminal, data, paste = !oneKey(data)) {
      const q = queueOf(terminal)
      for (const piece of inputPieces(data)) {
        const bytes = utf8.encode(piece).length
        const last = q.pieces.at(-1)
        if (last && last.bytes + bytes <= INPUT_MAX) {
          last.data += piece
          last.bytes += bytes
          last.paste ||= paste
        } else q.pieces.push({ data: piece, bytes, paste })
      }
      pump(terminal)
    },
    reset() {
      generation++
      queues.clear()
    },
    onCut(cb) {
      cuts.add(cb)
      return () => void cuts.delete(cb)
    },
  }
}

/** Mouse reports, in the encodings xterm.js sends: `\x1b[<35;1;10M` and `\x1b[M` with three bytes. */
// oxlint-disable-next-line no-control-regex
const MOUSE = /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3})+$/
/** What the wheel becomes for a full-screen program that takes no mouse: arrows. */
// oxlint-disable-next-line no-control-regex
const ARROWS = /^(?:\x1b[[O][AB])+$/

/** Input that the mouse made: it is about the text that is drawn, and nobody else's. `noKey`: no key is down. */
export function byMouse(data: string, noKey: boolean): boolean {
  return MOUSE.test(data) || (noKey && ARROWS.test(data))
}

export interface Target {
  terminal: number
  run: number
}

const sameRun = (a: Target | null, b: Target | null) => a !== null && b !== null && a.terminal === b.terminal && a.run === b.run

/**
 * Who a key belongs to: the terminal that had the keys at keydown, if this pane showed it then and still does. A key
 * whose pane was remounted with another terminal (or another run) before its input arrived is dropped, never sent to
 * what is there now. Input without a key (a paste from a menu, a mouse report) goes to what the pane shows. A key down
 * while the keys had just moved to another terminal, before its view took the focus, is that terminal's (`elsewhere`).
 */
export class KeyOwner {
  /** undefined: no key is down. null: the key down belongs to nobody here. */
  #at: Target | null | undefined = undefined
  /** The terminal with the keys at the last keydown. */
  #owner: number | null = null

  /** `focused`: the terminal with the keys; `shown`: the run this pane shows. */
  down(focused: number | null, shown: Target | null): void {
    this.#at = shown !== null && shown.terminal === focused ? { ...shown } : null
    this.#owner = focused
  }

  /** The terminal input that arrives now belongs to when it is not the one this pane shows (`shown`): the keys moved
   * there at the keydown, and its view has not taken the focus yet. Null: it is this pane's, or nobody's. */
  elsewhere(shown: Target | null): number | null {
    if (this.#at !== null || this.#owner === null) return null
    return this.#owner === shown?.terminal ? null : this.#owner
  }

  up(): void {
    this.#at = undefined
  }

  /** No key is down. */
  get none(): boolean {
    return this.#at === undefined
  }

  /** Where input that arrives now goes, with the pane showing `shown`; null: nowhere. */
  route(shown: Target | null): Target | null {
    if (this.#at === undefined) return shown
    return sameRun(this.#at, shown) ? shown : null
  }
}
