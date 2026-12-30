// The page's side of the view channel. The window hands the page a MessagePort once, after the page's `al-ready`
// (which carries the nonce from the URL fragment); the page takes a port only from its parent window and never reads
// the event's origin. Everything after that travels on the port. None of this is a rule of the app: the window and the
// daemon check every message again; the page checks only to fail early with a clear error.

import { AgentloftError } from '../../src/plugin/errors.ts'
import type { From } from '../../src/plugin.gen.ts'
import type { BlobRef, Json, TerminalId, ViewHost } from '../../src/plugin/base.ts'
import { blobUrl, putBlob, type Fetch } from './blobs.ts'
import { toError, type WireError } from './errors.ts'
import { fileSide, type ActedOut, type AskOut, type FileOut } from './file.ts'
import { find, matches, type KeyLike } from './keys.ts'
import { Listeners } from './listeners.ts'
import { Queue } from './queue.ts'
import { MAX_QUOTE, notesSide, type NotesOut } from './taker.ts'
import { apply, applyNames, fragment, type Root } from './theme.ts'
import type {
  BackendState,
  BlobPutOptions,
  Chord,
  PageFrom,
  RequestOptions,
  SendToAgentOptions,
  UploadItem,
  DropTarget,
  FileNote,
  TextNote,
  TextPassage,
  UploadOptions,
  UploadResult,
  View,
  ViewSize,
  ViewTheme,
} from './types.ts'

/** 1 MiB: the largest message, as JSON text in UTF-8. */
export const MAX_MESSAGE = 1024 * 1024
/** The most text `sendToAgent` takes, in bytes of UTF-8: what the daemon takes in one send. */
export const MAX_SEND = 64 * 1024
/** The most characters a typed line holds: the send gate's own cap. */
export const MAX_TYPED = 200

/**
 * Why a typed line is one no agent takes, as the send gate's rules for every agent say, or null: one line, no
 * control, separator or format character, no `@`, no leading space or core sign, at most 200 characters.
 */
function typedFault(typed: string): string | null {
  if (typed === '') return 'the typed line is empty'
  if ([...typed].length > MAX_TYPED) return 'the typed line is over 200 characters'
  if (/[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}\p{Cf}]/u.test(typed)) return 'the typed line holds a control or format character'
  if (typed.includes('@')) return 'the typed line holds an @'
  if (/^[\s/!#&]/u.test(typed)) return 'the typed line starts with a space or a refused sign'
  return null
}
const DEFAULT_TIMEOUT = 10_000
const MAX_TIMEOUT = 60_000
/**
 * How long the window has to answer an act. Each may wait on the person (an open or a copy without their click asks
 * first; a send waits for their Send or their closing the popover), so only a window that never answers runs it out.
 */
const ACT_TIMEOUT = 30 * 60_000
/** Messages from the backend kept until the page's first `onMessage`. */
const EARLY_MESSAGES = 256
const S = { code: 'KeyS', alt: false, shift: false } as const
const SAVE_KEYS: readonly Chord[] = [{ ...S, ctrl: true, meta: false }, { ...S, ctrl: false, meta: true }]
/** The tallest content height a settings page reports, in CSS pixels; the window keeps the card far lower. */
const MAX_HEIGHT = 100_000

/** What the page module needs from its window; the real one is in index.ts, tests give their own. */
export interface Env {
  readonly hash: string
  /** The parent window: where `al-ready` goes, and the only source a port is taken from. */
  readonly parent: { postMessage(message: unknown, targetOrigin: string): void }
  readonly root: Root | null
  readonly fetch: Fetch
  onWindowMessage(listener: (event: { source: unknown; data: unknown; ports: readonly PortLike[] }) => void): void
  onKeyDown(listener: (event: KeyLike & KeyEventLike) => void): void
  /** Starts measuring the content's height in CSS pixels (the body's bottom, its margin included), calling `listener`
   * once soon and then at most once a frame while it changes. Called once, and only for a settings page. */
  watchContentHeight(listener: (px: number) => void): void
  /** Whether a message's source is one of the page's own nested frames (a mail's original), not another window. */
  isOwnFrame(source: unknown): boolean
  /** The person pressed a key or a button of the mouse in the page, or (`picks`) that opens the system's dialog for files. */
  onPress(listener: (picks: boolean) => void): void
  /** Whether a click of the person's is active in the page; a click in a nested frame activates the page too. */
  hasGesture(): boolean
  /** Files from outside are held over the page, or let go there; `true` when somebody takes them. */
  onDrag(listener: () => boolean): void
  /** The keys left the page, it was hidden, or it goes away. */
  onLeave(listener: () => void): void
  /** The keys came to the page, or left it. */
  onKeys(listener: (here: boolean) => void): void
  /** Whether the page has the keys now. */
  hasKeys(): boolean
}

export interface KeyEventLike {
  preventDefault(): void
  stopPropagation(): void
  readonly repeat?: boolean
}

export interface PortLike {
  /** `includeUserActivation`: the browser tells the window with the message whether the person just acted in this page. */
  postMessage(message: unknown, options?: { includeUserActivation: boolean }): void
  onmessage: ((event: { data: unknown }) => void) | null
  start?(): void
}

interface Init {
  readonly host: ViewHost
  readonly side?: string
  readonly width: number
  readonly height: number
  /** The daemon's `From` from `view.attach`, as the window passes it on; the page shows it as a `PageFrom`. */
  readonly from: From
  readonly params?: Json
  readonly theme: ViewTheme
  readonly keys: Keys
  readonly backend: BackendState
  readonly blob: string
  /** The file of a view with the host `file`. */
  readonly file?: { readonly name: string; readonly line?: number; readonly readOnly: boolean; readonly kept?: Json }
  /** What showing a file in the system's file manager is called; absent where the window cannot. */
  readonly reveal?: string
  readonly upload?: true
  readonly drop?: true
}

interface Keys {
  readonly app: readonly Chord[]
  readonly declared: readonly Chord[]
  /** The one of the app's that is bold's while a text is typed in. */
  readonly bold?: Chord
}

type Outgoing =
  /** A request has `req` (answered by a `msg` with `re`), a post has `post` (answered by `done`): never both. */
  | { t: 'msg'; data: Json; req?: number; post?: number }
  | { t: 'key'; chord: Chord }
  | { t: 'esc'; handled: boolean }
  | { t: 'dirty'; dirty: boolean }
  | { t: 'here'; here: boolean }
  /** A settings page's content height, so its card fits it. */
  | { t: 'height'; px: number }
  | { t: 'act'; id: number; act: Act }
  | (AskOut & { id: number })
  | (ActedOut & { id: number })
  | FileOut
  | NotesOut<TextPassage>
  /** The person acted, and their choosing of files begins: the browser's own word of it does not last that long. */
  | { t: 'acted' }
  | { t: 'picks' }
  /** The answer to `used`. */
  | { t: 'heard' }
  /** Files from outside are held over the page. */
  | { t: 'drag' }
  /** The folder at the point the window asked about, by the number of its question. */
  | { t: 'place'; n: number; folder: string | null }
  /** Answered by `done` with its `paths`, and by `progress` before. */
  | { t: 'upload'; id: number; folder: string; files: { path: string; file: File }[] }
  /**
   * An act past its deadline, or a read nobody waits for: the window drops it (closes a Send to agent popover still
   * open), so it never goes through after.
   */
  | { t: 'cancel'; id: number }

/** What the window does for the page: open a link, copy text, or open the "Send to agent" popover. */
type Act =
  | { kind: 'open'; url: string }
  | { kind: 'copy'; text: string }
  | { kind: 'sendToAgent'; text?: string; typed?: string; to?: number }

/** The bytes of a message as JSON, or an error: not JSON, too big, or a `$` key (core's). */
export function check(message: unknown, what: string): { text: string; bytes: number } {
  if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
    const key = Object.keys(message).find((k) => k.startsWith('$'))
    if (key !== undefined) throw new AgentloftError('badParams', `${what}: the key "${key}" is core's; a plugin's keys cannot start with "$"`)
  }
  let text: string | undefined
  try {
    text = JSON.stringify(message)
  } catch {
    text = undefined
  }
  if (text === undefined) throw new AgentloftError('badParams', `${what}: the message is not JSON`)
  const bytes = new TextEncoder().encode(text).length
  if (bytes > MAX_MESSAGE) {
    throw new AgentloftError('limited', `${what}: the message is ${bytes} bytes; at most ${MAX_MESSAGE}. Send bigger data as a blob`, {
      reason: 'tooBig',
    })
  }
  return { text, bytes }
}

function deadline(options: RequestOptions | undefined): number {
  const ms = options?.timeoutMs ?? DEFAULT_TIMEOUT
  if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_TIMEOUT) {
    throw new AgentloftError('badParams', `timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT}`)
  }
  return ms
}

export function createView(env: Env): View {
  const seen = fragment(env.hash)
  if (seen !== null && env.root !== null) applyNames(env.root, seen.theme, seen.scheme)

  let port: PortLike | null = null
  let init: Init | null = null
  let host: ViewHost | undefined
  let size: ViewSize | undefined
  let theme: ViewTheme | undefined
  let keys: Keys = { app: [], declared: [] }
  /** The last press of the key for bold was the page's: held down, it is so until it is let go. */
  let boldHere = false
  let backend: BackendState = 'up'
  let wentDown = false
  let nextId = 1
  let sentHeight = 0
  const queue = new Queue<Outgoing>()
  const early: Json[] = []
  const requests = new Map<number, { resolve: (v: Json) => void; reject: (e: AgentloftError) => void }>()
  // Effects and posts, both answered by `done` with their id (one counter for every id the page gives).
  const acts = new Map<number, { resolve: (path?: string) => void; reject: (e: AgentloftError) => void }>()
  const posts = new Map<number, { resolve: () => void; reject: (e: AgentloftError) => void }>()
  const reads = new Map<number, { resolve: (v: string | Uint8Array | Blob | boolean[]) => void; reject: (e: AgentloftError) => void }>()
  const uploads = new Map<number, { resolve: (v: UploadResult) => void; reject: (e: AgentloftError) => void; heard: UploadOptions['onProgress'] }>()
  const messages = new Listeners<[Json]>()
  const resizes = new Listeners<[ViewSize]>()
  const themes = new Listeners<[ViewTheme]>()
  const backends = new Listeners<[BackendState]>()
  const reconnects = new Listeners<[]>()
  const keyHandlers = new Listeners<[Chord, KeyboardEvent]>()
  const escapes = new Listeners<[]>()
  /** The tab the window shows, once it said so: it never does to a page that may not know. */
  let shownTab: TerminalId | null | undefined
  const shownTabs = new Listeners<[TerminalId | null]>()
  let targets: DropTarget[] = []
  let ready!: () => void
  const readyPromise = new Promise<void>((r) => (ready = r))

  const send = (m: Outgoing) => port!.postMessage(m, { includeUserActivation: true })
  const out = (m: Outgoing, bytes: number): Promise<void> => {
    if (init !== null) {
      send(m)
      return Promise.resolve()
    }
    if (!queue.push(m, bytes)) {
      return Promise.reject(
        new AgentloftError('limited', 'the page is not connected yet and 256 messages or 4 MiB are already waiting', {
          reason: 'queueFull',
        }),
      )
    }
    return Promise.resolve()
  }

  const need = <T>(value: T | undefined, what: string): T => {
    if (init === null) throw new AgentloftError('unavailable', `view.${what} is known once view.ready resolves`, { reason: 'notReady' })
    return value as T
  }

  /** Whole CSS pixels from 1 to 100000, sent only when they changed. */
  const reportHeight = (px: number) => {
    if (!Number.isFinite(px)) return
    const whole = Math.min(MAX_HEIGHT, Math.max(1, Math.ceil(px)))
    if (whole === sentHeight) return
    sentHeight = whole
    send({ t: 'height', px: whole })
  }

  /** Esc: the newest handler first; true when one used it. */
  const escape = (): boolean => escapes.newest().some((fn) => fn() === true)

  const onPort = (data: unknown) => {
    if (data === null || typeof data !== 'object') return
    const m = data as Record<string, unknown> & { t?: unknown }
    switch (m.t) {
      case 'init': {
        if (init !== null) return
        const i = m as unknown as Init
        init = i
        host = i.host
        size = { width: i.width, height: i.height }
        theme = i.theme
        keys = i.keys
        backend = i.backend
        side.begin(i.file?.line, i.file?.kept)
        if (env.root !== null) apply(env.root, i.theme)
        // They may have come while the page loaded.
        if (env.hasKeys()) send({ t: 'here', here: true })
        for (const q of queue.drain()) send(q)
        if (i.host === 'settings') env.watchContentHeight(reportHeight)
        ready()
        return
      }
      case 'msg': {
        const re = m['re']
        if (typeof re === 'number') {
          const pending = requests.get(re)
          if (pending === undefined) return
          requests.delete(re)
          if (m['error'] !== undefined) pending.reject(toError(m['error'] as WireError))
          else pending.resolve((m['data'] ?? null) as Json)
          return
        }
        const msg = (m['data'] ?? null) as Json
        if (messages.size === 0) {
          if (early.length < EARLY_MESSAGES) early.push(msg)
        } else messages.emit(msg)
        return
      }
      case 'theme': {
        const t = m as unknown as ViewTheme & { t: string }
        theme = { name: t.name, scheme: t.scheme, colors: t.colors, mono: t.mono }
        if (env.root !== null) apply(env.root, theme)
        themes.emit(theme)
        return
      }
      case 'host': {
        if (typeof m['kind'] === 'string') host = m['kind'] as ViewHost
        size = { width: Number(m['width']), height: Number(m['height']) }
        resizes.emit(size)
        return
      }
      case 'keys': {
        keys = { app: (m['app'] ?? []) as Chord[], declared: (m['declared'] ?? []) as Chord[], ...(m['bold'] ? { bold: m['bold'] as Chord } : {}) }
        return
      }
      case 'state': {
        const next = m['backend'] === 'down' ? 'down' : 'up'
        if (next === backend) return
        backend = next
        backends.emit(next)
        if (next === 'down') wentDown = true
        else if (wentDown) {
          wentDown = false
          reconnects.emit()
        }
        if (next === 'down') {
          for (const table of [requests, posts] as Map<number, { reject: (e: AgentloftError) => void }>[]) {
            for (const [id, p] of table) {
              table.delete(id)
              p.reject(new AgentloftError('unavailable', 'the plugin stopped before it answered', { reason: 'backendDown' }))
            }
          }
        }
        return
      }
      case 'esc': {
        send({ t: 'esc', handled: escape() })
        return
      }
      case 'shownTab': {
        const terminal = m['terminal']
        if ((terminal !== null && typeof terminal !== 'number') || terminal === shownTab) return
        shownTab = terminal as TerminalId | null
        shownTabs.emit(shownTab)
        return
      }
      case 'file': {
        if (typeof m['line'] === 'number') side.line(m['line'])
        return
      }
      case 'bytes':
        side.bytesChanged()
        return
      case 'change': {
        if (typeof m['text'] === 'string' && typeof m['at'] === 'number') side.change(m['text'], m['at'])
        return
      }
      case 'flush': {
        if (typeof m['id'] === 'number') side.flush(m['id'])
        return
      }
      case 'notes': {
        const notes = Array.isArray(m['notes']) ? (m['notes'] as unknown[]) : null
        if (init?.file !== undefined) side.notes(notes as FileNote[] | null)
        else item.notes(notes as TextNote[] | null)
        return
      }
      case 'toNote': {
        if (typeof m['id'] === 'number') (init?.file !== undefined ? side : item).reveal(m['id'])
        return
      }
      case 'read': {
        const pending = typeof m['id'] === 'number' ? reads.get(m['id']) : undefined
        if (pending === undefined) return
        if (typeof m['text'] === 'string') {
          if (typeof m['at'] === 'number') side.read(m['text'], m['at'])
          pending.resolve(m['text'])
        } else if (m['bytes'] instanceof ArrayBuffer) pending.resolve(typeof m['type'] === 'string' ? new Blob([m['bytes']], { type: m['type'] }) : new Uint8Array(m['bytes']))
        else if (Array.isArray(m['there'])) pending.resolve(m['there'] as boolean[])
        else pending.reject(toError((m['error'] ?? { code: 'failed', message: 'the file could not be read' }) as WireError))
        return
      }
      case 'drag': {
        const { n, x, y } = m
        const target = targets.at(-1)
        if (typeof n !== 'number' || typeof x !== 'number' || typeof y !== 'number') {
          target?.left()
          return
        }
        let folder: unknown = null
        try {
          folder = target?.over(x, y)
        } finally {
          send({ t: 'place', n, folder: typeof folder === 'string' ? folder : null })
        }
        return
      }
      case 'dropped': {
        const { paths, folder } = m
        if (Array.isArray(paths) && typeof folder === 'string') targets.at(-1)?.dropped?.(paths as string[], folder)
        return
      }
      case 'progress': {
        const { id, sent, total } = m
        if (typeof id === 'number' && typeof sent === 'number' && typeof total === 'number') uploads.get(id)?.heard?.({ sent, total })
        return
      }
      case 'used':
        // At once: it goes without an act, by the browser's word, for this one is over. So the window knows that the next is a new one.
        return send({ t: 'heard' })
      case 'done': {
        const id = m['id']
        if (typeof id !== 'number') return
        const up = uploads.get(id)
        if (up !== undefined) {
          if (m['error'] !== undefined) up.reject(toError(m['error'] as WireError))
          else up.resolve({ paths: (m['paths'] ?? []) as (string | null)[] })
          return
        }
        const table = acts.has(id) ? acts : posts
        const pending: { resolve: (path?: string) => void; reject: (e: AgentloftError) => void } | undefined = table.get(id)
        if (pending === undefined) return
        table.delete(id)
        if (m['error'] !== undefined) pending.reject(toError(m['error'] as WireError))
        else pending.resolve(typeof m['path'] === 'string' ? m['path'] : undefined)
        return
      }
    }
  }

  env.onWindowMessage((event) => {
    // The port comes from the parent only, once; a frame's own children (a mail's original) may send links.
    if (event.source === env.parent) {
      const d = event.data as { type?: unknown; nonce?: unknown } | null
      if (port !== null || d === null || typeof d !== 'object' || d.type !== 'al-port') return
      if (seen === null || d.nonce !== seen.nonce) return
      const p = event.ports[0]
      if (p === undefined) return
      port = p
      p.onmessage = (e) => onPort(e.data)
      p.start?.()
      return
    }
    // A link from the page's own nested frame (frame-links.js), clicked by the person. Another window (another
    // plugin's frame beside this one) is never obeyed, and nor is a request no click of the person's started.
    const d = event.data as { type?: unknown; href?: unknown } | null
    if (d === null || typeof d !== 'object' || d.type !== 'al-link' || typeof d.href !== 'string') return
    if (env.isOwnFrame(event.source) && env.hasGesture()) {
      void view.openUrl(d.href).catch(() => {})
    }
  })

  env.onKeyDown((e) => {
    if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      if (escape()) {
        e.preventDefault()
        return
      }
      if (init !== null) send({ t: 'esc', handled: false })
      return
    }
    if (init === null) return
    const app = find(keys.app, e)
    if (app !== undefined) {
      // Stopped before the page is asked: whatever its handler does, the key is not the browser's.
      e.preventDefault()
      e.stopPropagation()
      if (keys.bold !== undefined && matches(keys.bold, e)) {
        if (e.repeat !== true) boldHere = side.bold()
      } else boldHere = false
      if (!boldHere) send({ t: 'key', chord: app })
      return
    }
    // Ctrl or Cmd with S, whichever the person's system has: the window saves, the browser does not.
    if (init.file !== undefined && find(SAVE_KEYS, e) !== undefined && side.save()) {
      e.preventDefault()
      return
    }
    const declared = find(keys.declared, e)
    if (declared !== undefined) keyHandlers.emit(declared, e as unknown as KeyboardEvent)
  })

  env.onPress((picks) => {
    // Only a page that can upload says so.
    if (init?.upload === true) send({ t: picks ? 'picks' : 'acted' })
  })
  env.onDrag(() => {
    if (init?.drop !== true || targets.length === 0) return false
    send({ t: 'drag' })
    return true
  })
  env.onLeave(() => {
    side.leave()
    item.tell()
  })
  // Not every browser's window can see for itself that the person went on from one page to another.
  env.onKeys((here) => {
    if (init !== null) send({ t: 'here', here })
  })

  /** An act the window carries out, answered `done` within `ms`; past it, `timeout`, and a late answer is ignored. */
  const act = async (a: Act): Promise<void> => void (await acted(a.kind, (id) => ({ t: 'act', id, act: a })))
  const acted = (what: string, message: (id: number) => Outgoing): Promise<string | undefined> => {
    const ms = ACT_TIMEOUT
    const id = nextId++
    return new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        acts.delete(id)
        // The page has said it failed: the window must not still do it.
        out({ t: 'cancel', id }, 0).catch(() => {})
        reject(new AgentloftError('timeout', `${what} had no answer in ${ms} ms`))
      }, ms)
      // A deadline alone keeps nothing running (Node's timers can say so; a browser's need not).
      ;(timer as { unref?: () => void }).unref?.()
      const end = () => {
        acts.delete(id)
        clearTimeout(timer)
      }
      acts.set(id, {
        resolve: (path) => {
          end()
          resolve(path)
        },
        reject: (e) => {
          end()
          reject(e)
        },
      })
      out(message(id), 0).catch((e: unknown) => {
        end()
        reject(e)
      })
    })
  }

  /** A post or a request: checked, sent (or queued), then waiting for its answer, its deadline or its signal. */
  function waitFor<T>(
    table: Map<number, { resolve: (v: T) => void; reject: (e: AgentloftError) => void }>,
    what: string,
    message: Json,
    options: RequestOptions | undefined,
    wrap: (data: Json, id: number) => Outgoing,
  ): Promise<T> {
    let text: string
    let bytes: number
    let ms: number
    try {
      ;({ text, bytes } = check(message, what))
      ms = deadline(options)
    } catch (e) {
      return Promise.reject(e)
    }
    if (init !== null && backend === 'down') {
      return Promise.reject(new AgentloftError('unavailable', 'the plugin is not running; try again when it is back', { reason: 'backendDown' }))
    }
    return pend(table, what, ms, options?.signal, (id) => wrap(JSON.parse(text) as Json, id), bytes)
  }

  /** Sends one message and waits for its answer in `table`, its deadline or its signal. */
  function pend<T>(
    table: Map<number, { resolve: (v: T) => void; reject: (e: AgentloftError) => void }>,
    what: string,
    ms: number,
    signal: AbortSignal | undefined,
    message: (id: number) => Outgoing,
    bytes: number,
    /** Told when the page stops waiting. */
    dropped: (id: number) => void = () => {},
  ): Promise<T> {
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      const end = () => {
        table.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => {
        end()
        dropped(id)
        reject(new AgentloftError('cancelled', `${what} was aborted`))
      }
      const timer = setTimeout(() => {
        end()
        dropped(id)
        reject(new AgentloftError('timeout', `${what} had no answer in ${ms} ms`))
      }, ms)
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      table.set(id, {
        resolve: (v) => {
          end()
          resolve(v)
        },
        reject: (e) => {
          end()
          reject(e)
        },
      })
      out(message(id), bytes).catch((e: unknown) => {
        end()
        reject(e)
      })
    })
  }

  /** The window reads the file: the backend's state has no say in it. */
  const ask = <T>(what: string, m: AskOut, options: RequestOptions | undefined, usual = DEFAULT_TIMEOUT): Promise<T> => {
    let ms: number
    try {
      ms = deadline({ timeoutMs: options?.timeoutMs ?? usual })
    } catch (e) {
      return Promise.reject(e)
    }
    const drop = (id: number) => void out({ t: 'cancel', id }, 0).catch(() => {})
    return pend(reads, what, ms, options?.signal, (id) => ({ ...m, id }), 0, drop) as Promise<T>
  }
  const side = fileSide({
    info: () => init!.file!,
    ask,
    acted: (what, m) => acted(what, (id) => ({ ...m, id })),
    send: (m) => init !== null && send(m),
  })
  /** The notes on the item it shows; before the window is there, what the page tells of them waits. */
  const item = notesSide<TextPassage, TextNote>(
    (m) => void out(m, 0).catch(() => {}),
    ({ start, end, quote }) => ({ start, end, quote: quote.slice(0, MAX_QUOTE) }),
  )

  const view: View = {
    ready: readyPromise,
    get host() {
      return need(host, 'host')
    },
    get size() {
      return need(size, 'size')
    },
    get params() {
      return need(init ?? undefined, 'params').params
    },
    get from() {
      return pageFrom(need(init ?? undefined, 'from').from)
    },
    get theme() {
      return need(theme, 'theme')
    },
    get backend() {
      return backend
    },
    get reveal() {
      return need(init ?? undefined, 'reveal').reveal
    },
    get file() {
      return need(init ?? undefined, 'file').file === undefined ? undefined : side.file
    },
    takeNotes: item.take,
    post(message, options) {
      return waitFor(posts, 'view.post', message, options, (data, id) => ({ t: 'msg', data, post: id })).then(() => {})
    },
    request(message, options) {
      return waitFor(requests, 'view.request', message, options, (data, id) => ({ t: 'msg', data, req: id }))
    },
    onMessage(handler) {
      const r = messages.add(handler)
      for (const m of early.splice(0)) messages.emit(m)
      return r
    },
    onResize: (h) => resizes.add(h),
    onTheme: (h) => themes.add(h),
    onBackend: (h) => backends.add(h),
    onReconnect: (h) => reconnects.add(h),
    setDirty(dirty) {
      void out({ t: 'dirty', dirty: dirty === true }, 0).catch(() => {})
    },
    onShownTab(handler) {
      const r = shownTabs.add(handler)
      if (shownTab !== undefined) handler(shownTab)
      return r
    },
    onKey: (h) => keyHandlers.add(h),
    onEscape: (h) => escapes.add(h),
    takeDrops(target) {
      targets.push(target)
      const dispose = () => {
        targets = targets.filter((t) => t !== target)
      }
      return { dispose, [Symbol.dispose]: dispose }
    },
    openUrl(url) {
      let u: URL
      try {
        u = new URL(url)
      } catch {
        return Promise.reject(new AgentloftError('badParams', `openUrl: "${url}" is not a URL`))
      }
      // To whom a mail may go is agentloft's to check.
      if ((u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'mailto:') || u.username !== '' || u.password !== '') {
        return Promise.reject(new AgentloftError('badParams', 'openUrl: only http and https pages, without a user or password, and mail addresses'))
      }
      return act({ kind: 'open', url: u.href })
    },
    copy(text) {
      if (typeof text !== 'string') return Promise.reject(new AgentloftError('badParams', 'copy: text must be a string'))
      if (new TextEncoder().encode(text).length > MAX_MESSAGE) {
        return Promise.reject(new AgentloftError('limited', 'copy: at most 1 MiB of text', { reason: 'tooBig' }))
      }
      return act({ kind: 'copy', text })
    },
    blobUrl(ref: BlobRef) {
      return blobUrl(need(init ?? undefined, 'blobUrl').blob, ref)
    },
    blobs: {
      async put(data, options: BlobPutOptions) {
        await readyPromise
        return putBlob(env.fetch, init!.blob, data, options)
      },
    },
    sendToAgent(options?: SendToAgentOptions) {
      const text = options?.text
      const typed = options?.typed
      const to = options?.to
      if (text !== undefined && typeof text !== 'string') {
        return Promise.reject(new AgentloftError('badParams', 'sendToAgent: text must be a string'))
      }
      if (text !== undefined && new TextEncoder().encode(text).length > MAX_SEND) {
        return Promise.reject(new AgentloftError('limited', 'sendToAgent: at most 64 KiB of text', { reason: 'tooBig' }))
      }
      if (to !== undefined && !(Number.isSafeInteger(to) && to > 0)) {
        return Promise.reject(new AgentloftError('badParams', "sendToAgent: to is an agent's terminal"))
      }
      if (typed !== undefined) {
        if (typeof typed !== 'string') return Promise.reject(new AgentloftError('badParams', 'sendToAgent: typed must be a string'))
        if (text === undefined) return Promise.reject(new AgentloftError('badParams', 'sendToAgent: a typed line goes with text'))
        const fault = typedFault(typed)
        if (fault !== null) return Promise.reject(new AgentloftError('badParams', `sendToAgent: ${fault}`))
      }
      // The window answers `done` on Send, or `done` with `cancelled` when the person closes the popover.
      return act({
        kind: 'sendToAgent',
        ...(text === undefined ? {} : { text }),
        ...(typed === undefined ? {} : { typed }),
        ...(to === undefined ? {} : { to }),
      })
    },
    get canUpload() {
      return need(init ?? undefined, 'canUpload').upload === true
    },
    upload(files, options) {
      const bad = (why: string) => Promise.reject(new AgentloftError('badParams', `upload: ${why}`))
      if (typeof options?.folder !== 'string') return bad('folder is a folder of the project, or "" for its own')
      const items: { path: string; file: File }[] = []
      for (const f of files as Iterable<File | UploadItem>) {
        const file = f instanceof File ? f : f?.file
        if (!(file instanceof File)) return bad('files are those the person chose, each a File or { file, path }')
        const path = f instanceof File ? f.webkitRelativePath || f.name : f.path
        if (typeof path !== 'string' || path === '') return bad('a file has no path')
        items.push({ path, file })
      }
      const { folder, onProgress: heard, signal } = options
      const cancelled = () => new AgentloftError('cancelled', 'the upload was cancelled')
      if (signal?.aborted) return Promise.reject(cancelled())
      const id = nextId++
      return new Promise<UploadResult>((resolve, reject) => {
        const end = () => {
          uploads.delete(id)
          signal?.removeEventListener('abort', abort)
        }
        const abort = () => {
          end()
          out({ t: 'cancel', id }, 0).catch(() => {})
          reject(cancelled())
        }
        const failed = (e: AgentloftError) => {
          end()
          reject(e)
        }
        signal?.addEventListener('abort', abort, { once: true })
        uploads.set(id, { heard, reject: failed, resolve: (v) => (end(), resolve(v)) })
        out({ t: 'upload', id, folder, files: items }, 0).catch(failed)
      })
    },
  }

  if (seen !== null) env.parent.postMessage({ type: 'al-ready', nonce: seen.nonce }, '*')
  return view
}

/** The person a page is open for: the owner, or a guest with the access the guest was given. A principal that is not
 * a person (the daemon never attaches a page for one) gets the narrowest access. */
function pageFrom(from: From): PageFrom {
  const p = from.principal
  const access = p.kind === 'owner' ? 'owner' : p.kind === 'guest' ? p.access : 'read'
  return { access, client: from.client ?? 0 }
}
