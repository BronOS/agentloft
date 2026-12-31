// The channel between the client and one plugin page in its sandboxed frame. The page says it is ready with the nonce
// its URL carried; the client hands it a `MessagePort` once, and from then on they talk only on that port. Who sent the
// ready is told by `event.source` (the frame's own window), never by `event.origin`: every sandboxed page's origin is
// the same "null". A frame that loads a second time navigated itself away from its page: the channel ends there.
//
// Everything a page sends is checked here, and anything else is dropped: a page is a stranger's code.

import { UPLOAD_FILES_MAX, type JsonValue, type Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { openInSystem } from '../files/system.ts'
import { ACTIVE_MS, acts, gesture, type Activation } from './gesture.ts'
import { actedIn, crossed, hasKeys } from './frameFocus.ts'
import type { PageKeys } from './frameKeys.ts'
import type { FileAnswer, FileForm, Link, NoteMark, PageBox, Passage, TextPassage } from './pageFile.ts'

/** Where a view is shown, as the page hears it. */
export interface HostSize {
  kind: 'tab' | 'zone' | 'overlay' | 'slot' | 'settings' | 'file'
  side?: 'left' | 'right' | 'bottom'
  width: number
  height: number
}

/** The theme as the page gets it: the design system's colour tokens with their values, the terminal font. */
export interface PageTheme {
  name: string
  scheme: 'light' | 'dark'
  colors: Record<string, string>
  mono: { family: string; size: number }
}

/** The page's first state, the first message on the port: nothing comes before it. Where it is shown is `host`
 * here (the page's `view.host`), and `kind` only in a later host message. */
export interface Init extends Omit<HostSize, 'kind'> {
  host: HostSize['kind']
  from: unknown
  params?: unknown
  theme: PageTheme
  keys: PageKeys
  backend: 'up' | 'down'
  /** The path a page reads and posts its blobs under. */
  blob: string
  /** The file it was opened for, in a file's pane: its name alone, never where it is. */
  file?: { name: string; line?: number; readOnly: boolean; kept?: JsonValue }
  /** What showing a file in the system's file manager is called; absent where this window cannot. */
  reveal?: string
  /** The page may ask for an upload here. */
  upload?: true
  /** Files that are dropped on the page go into the project here. */
  drop?: true
}

/** A refusal as the page hears it: the daemon's code, its word for programs, and its words. */
export type PageError = { code: string; reason?: string; message?: string }

/** What the client sends a page on the port. */
export type ToPage =
  | ({ t: 'init' } & Init)
  /** From the backend: `re` answers the page's request of that number, with `error` when it failed. */
  | { t: 'msg'; data: unknown; re?: number; error?: PageError }
  | ({ t: 'theme' } & PageTheme)
  | ({ t: 'host' } & HostSize)
  | ({ t: 'keys' } & PageKeys)
  | { t: 'state'; backend: 'up' | 'down' }
  | { t: 'esc' }
  /** `paths`: of an upload, where each file is. `path`: of a picture that was saved, from its file's folder. */
  | { t: 'done'; id: number; error?: PageError; paths?: (string | null)[]; path?: string }
  /** An act of the person's in this page is used up: what the page sends next, `heard`, says without one, so that the one after is new. */
  | { t: 'used' }
  /** How far an upload is, in bytes. */
  | { t: 'progress'; id: number; sent: number; total: number }
  /** Which folder is at this point of the page, for files held over it; without one they are gone. Answered `place`. */
  | { t: 'drag'; n?: number; x?: number; y?: number }
  /** What was dropped is in the project. */
  | { t: 'dropped'; paths: string[]; folder: string }
  /** Its file was opened at another line. */
  | { t: 'file'; line: number }
  /** The page's file, as it asked for it. */
  | ({ t: 'read'; id: number } & (Exclude<FileAnswer, { bytes: ArrayBuffer }> | { bytes: ArrayBuffer }))
  /** A picture near the file, and which files are there: also asked for by the page. */
  | { t: 'read'; id: number; bytes: ArrayBuffer; type: string }
  | { t: 'read'; id: number; there: boolean[] }
  /** The page's file has another text now. */
  | { t: 'change'; text: string; at: number }
  /** The bytes of the page's file are others on disk than it read. */
  | { t: 'bytes' }
  /** What is typed and not handed over yet comes now; answered `flushed`. */
  | { t: 'flush'; id: number }
  /** The person's notes on the page's file, to mark; null: none are written here. */
  | { t: 'notes'; notes: NoteMark<Passage | TextPassage>[] | null }
  /** The person wants to see this note's text. */
  | { t: 'toNote'; id: number }
  /** The terminal whose tab this window shows; null: none of the page's project. Only to a page that may know it. */
  | { t: 'shownTab'; terminal: number | null }

/** An effect a page asks the client for. It runs at once only right after the person's own click. `sendToAgent` only
 * opens core's popover: the person picks the agent and presses Send there, so it needs no click in the page. */
export type Act = { kind: 'open'; url: string } | { kind: 'copy'; text: string } | { kind: 'sendToAgent'; text?: string; typed?: string; to?: number }

/** An effect the daemon rules on and sends back to this window: every act but sending to an agent. */
export type EffectAct = Exclude<Act, { kind: 'sendToAgent' }>

/** Files the person chose in a page, for a folder of the project. */
export interface UploadAsk {
  folder: string
  files: { path: string; file: File }[]
}

/** What a page may send on the port, once checked. */
export type FromPage =
  /** `req`: the page waits for the backend's answer to this one. */
  /** `req`: a request, answered with its data; `post`: a post, answered `done`. Never both. */
  | { t: 'msg'; data: unknown; req?: number; post?: number }
  | { t: 'esc'; handled: boolean }
  | { t: 'key'; chord: Shortcut }
  | { t: 'dirty'; dirty: boolean }
  /** The keys came to the page, or left it: its own word, which can only take from it what this window would give it. */
  | { t: 'here'; here: boolean }
  | { t: 'act'; id: number; act: Act }
  /** It goes at once after the person's own act: a press in the page, or the choosing of the files itself. */
  | ({ t: 'upload'; id: number } & UploadAsk)
  /** The person pressed something in the page. The browser's word for it reaches this window a moment later, and is gone
   * once the system's own dialog for files has been up. */
  | { t: 'acted' }
  /** That dialog opens, for the last press. */
  | { t: 'picks' }
  /** Files from outside are held over the page, which takes them: the window puts its cover there. */
  | { t: 'drag' }
  | { t: 'place'; n: number; folder: string | null }
  /** An act the client will not take, answered with why at once: the page never waits on an ask that went nowhere.
   * `upload`: more files than any upload takes, which the person hears from the window. */
  | { t: 'refused'; id: number; error: PageError; upload?: true }
  /** Its content's height in CSS pixels: a settings view's card follows it. */
  | { t: 'height'; px: number }
  /** The page asks for its file. */
  | { t: 'read'; id: number; form: FileForm }
  /** The person typed in its file: the whole text, typed over the text numbered `at`. */
  | { t: 'edited'; text: string; at: number }
  /** The file is saved now. `asked`: by the person's key; else they left the page. */
  | { t: 'save'; asked: boolean }
  | { t: 'flushed'; id: number }
  /** What lies near its file (ADR 0079). Answered by a `read`. */
  | { t: 'picture'; id: number; path: string }
  | { t: 'hasFiles'; id: number; paths: string[] }
  /** The person clicked a link, or pasted a picture. One goes with one act of theirs. Answered `done`. */
  | ({ t: 'follow'; id: number } & Link)
  | { t: 'addPicture'; id: number; name: string; bytes: ArrayBuffer }
  /** For the next page of its pane. */
  | { t: 'keep'; value: JsonValue }
  /** Whether the page marks notes, and tells what is selected. */
  | { t: 'takesNotes'; on: boolean }
  | { t: 'selected'; passage: Passage | TextPassage | null; at: PageBox | null }
  | { t: 'moved'; notes: (({ id: number } & (Passage | TextPassage)) | { id: number; gone: true })[] }
  | { t: 'pressed'; id: number }
  /**
   * The page gave up on an act or a read (its deadline passed): the window takes it back, so it never goes through
   * after. Of the acts only an ask to send to an agent waits that long (its popover closes); a link or a copy is done
   * once the daemon answers.
   */
  | { t: 'cancel'; id: number }

/** The most a page may say its content's height is; the host keeps its own bounds within it. */
export const MAX_HEIGHT = 100_000

/** The most text a page may ask to copy (the message cap). */
export const MAX_COPY = 1024 * 1024

/** The most text a page may ask to send to an agent, in bytes of UTF-8: what the daemon takes in one send. */
export const MAX_SEND = 64 * 1024
/** The longest text of its file a page may hand over, in characters: the most of a file that is shown. */
export const MAX_TEXT = 16 * 1024 * 1024
/** The most files a page may hand over, those included that no upload takes. */
export const MAX_FILES = 20_000
const MAX_PATH = 4096
/** The most paths a page may ask about at once: as many as the daemon answers. */
export const MAX_PATHS = 200
/** The biggest picture a page may give to be saved, in bytes: what the daemon takes. */
export const MAX_PICTURE = 20 * 1024 * 1024
/** The biggest value kept for the next page, in bytes of JSON. */
export const MAX_KEPT = 1024
/** The longest quote of a passage, in characters. */
export const MAX_QUOTE = 4000
/** The most notes on one file or item. */
export const MAX_NOTES = 200
const utf8 = new TextEncoder()

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const MODS = ['ctrl', 'alt', 'shift', 'meta'] as const

function shortcut(x: unknown): Shortcut | null {
  if (!isObj(x) || typeof x.code !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(x.code)) return null
  if (!MODS.every((m) => typeof x[m] === 'boolean')) return null
  return { code: x.code, ctrl: x.ctrl as boolean, alt: x.alt as boolean, shift: x.shift as boolean, meta: x.meta as boolean }
}

/** A number a page names its request or effect by: a whole number that fits the wire. */
const wireId = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 0x7fff_ffff

/** A path or a name as a page gives it. Half a letter, which no name on a disk has, would make the message to the daemon one it
 * cannot read. */
const given = (x: unknown): string | null => (typeof x === 'string' && x.length <= MAX_PATH ? x.replace(/\p{Cs}/gu, '\ufffd') : null)

/** `given`, of a path that is only asked about. One too long is nowhere, as the daemon says of it too, and '' stands for it: a
 * document has such links (a picture written out in one), and the page is answered about the others. */
const askedAbout = (x: unknown): string | null => (typeof x === 'string' && x.length > MAX_PATH ? '' : given(x))

/** A value as plain JSON, or undefined: not JSON, or too big. */
function small(x: unknown): JsonValue | undefined {
  try {
    const text = JSON.stringify(x) as string | undefined
    return text !== undefined && utf8.encode(text).length <= MAX_KEPT ? (JSON.parse(text) as JsonValue) : undefined
  } catch {
    return undefined
  }
}

function passage(x: unknown): Passage | TextPassage | null {
  if (!isObj(x)) return null
  const { line, column, endLine, endColumn, start, end, quote } = x
  if (typeof quote !== 'string' || quote === '' || quote.length > MAX_QUOTE) return null
  if (line === undefined) return wireId(start) && wireId(end) && end > start ? { start, end, quote } : null
  if (!wireId(line) || !wireId(column) || !wireId(endLine) || !wireId(endColumn)) return null
  if (line < 1 || endLine < line || (endLine === line && endColumn <= column)) return null
  return { line, column, endLine, endColumn, quote }
}

/** A place in the page, wherever it says: it may be far out of sight. */
function box(x: unknown): PageBox | null {
  if (!isObj(x)) return null
  const { left, top, bottom } = x
  return typeof left === 'number' && typeof top === 'number' && typeof bottom === 'number' && [left, top, bottom].every(Number.isFinite) ? { left, top, bottom } : null
}

/** A page's message as the client accepts it, or null. A copy carries its text; nothing else is taken on its word. */
export function readPage(x: unknown): FromPage | null {
  if (!isObj(x)) return null
  switch (x.t) {
    case 'msg': {
      if (!('data' in x)) return null
      if (x.req !== undefined && x.post !== undefined) return null
      if (x.req !== undefined) return wireId(x.req) ? { t: 'msg', data: x.data, req: x.req } : null
      if (x.post !== undefined) return wireId(x.post) ? { t: 'msg', data: x.data, post: x.post } : null
      return { t: 'msg', data: x.data }
    }
    case 'esc':
      return typeof x.handled === 'boolean' ? { t: 'esc', handled: x.handled } : null
    case 'key': {
      const chord = shortcut(x.chord)
      return chord ? { t: 'key', chord } : null
    }
    case 'dirty':
      return typeof x.dirty === 'boolean' ? { t: 'dirty', dirty: x.dirty } : null
    case 'here':
      return typeof x.here === 'boolean' ? { t: 'here', here: x.here } : null
    case 'drag':
      return { t: 'drag' }
    case 'place':
      return wireId(x.n) && (x.folder === null || (typeof x.folder === 'string' && x.folder.length <= MAX_PATH)) ? { t: 'place', n: x.n, folder: x.folder } : null
    case 'cancel':
      return wireId(x.id) ? { t: 'cancel', id: x.id } : null
    case 'read':
      return wireId(x.id) && (x.form === 'text' || x.form === 'bytes') ? { t: 'read', id: x.id, form: x.form } : null
    case 'picture': {
      const path = askedAbout(x.path)
      return wireId(x.id) && path !== null ? { t: 'picture', id: x.id, path } : null
    }
    case 'hasFiles': {
      if (!wireId(x.id) || !Array.isArray(x.paths) || x.paths.length > MAX_PATHS) return null
      const paths = (x.paths as unknown[]).map(askedAbout)
      return paths.every((p) => p !== null) ? { t: 'hasFiles', id: x.id, paths } : null
    }
    case 'follow': {
      if (!wireId(x.id)) return null
      const path = given(x.path)
      const { id, line, split } = x
      if (path === null || (line !== undefined && !(wireId(line) && line > 0)) || (split !== undefined && typeof split !== 'boolean')) return { t: 'refused', id, error: { code: 'badParams' } }
      return { t: 'follow', id, path, ...(line === undefined ? {} : { line }), ...(split ? { split } : {}) }
    }
    case 'addPicture': {
      if (!wireId(x.id)) return null
      const name = given(x.name)
      if (name === null || !(x.bytes instanceof ArrayBuffer) || x.bytes.byteLength === 0) return { t: 'refused', id: x.id, error: { code: 'badParams' } }
      if (x.bytes.byteLength > MAX_PICTURE) return { t: 'refused', id: x.id, error: { code: 'limited', reason: 'tooBig' } }
      return { t: 'addPicture', id: x.id, name, bytes: x.bytes }
    }
    case 'keep': {
      const value = small(x.value)
      return value === undefined ? null : { t: 'keep', value }
    }
    case 'edited':
      return typeof x.text === 'string' && x.text.length <= MAX_TEXT && wireId(x.at) ? { t: 'edited', text: x.text, at: x.at } : null
    case 'save':
      return typeof x.asked === 'boolean' ? { t: 'save', asked: x.asked } : null
    case 'flushed':
      return wireId(x.id) ? { t: 'flushed', id: x.id } : null
    case 'takesNotes':
      return typeof x.on === 'boolean' ? { t: 'takesNotes', on: x.on } : null
    case 'selected': {
      if (x.passage === null) return { t: 'selected', passage: null, at: null }
      const p = passage(x.passage)
      return p ? { t: 'selected', passage: p, at: box(x.at) } : null
    }
    case 'moved': {
      if (!Array.isArray(x.notes) || x.notes.length > MAX_NOTES) return null
      const notes = (x.notes as unknown[]).map((n) => {
        if (!isObj(n) || !wireId(n.id)) return null
        if (n.gone === true) return { id: n.id, gone: true as const }
        const p = passage(n)
        return p && { id: n.id, ...p }
      })
      return notes.every((n) => n !== null) ? { t: 'moved', notes } : null
    }
    case 'pressed':
      return wireId(x.id) ? { t: 'pressed', id: x.id } : null
    case 'acted':
    case 'picks':
      return { t: x.t }
    case 'upload': {
      if (!wireId(x.id)) return null
      const { id, folder, files } = x
      const bad: FromPage = { t: 'refused', id, error: { code: 'badParams' } }
      if (typeof folder !== 'string' || folder.length > MAX_PATH || !Array.isArray(files)) return bad
      if (files.length > MAX_FILES) {
        const message = `Up to ${UPLOAD_FILES_MAX.toLocaleString('en-US')} files go up at once, and there are more than ${MAX_FILES.toLocaleString('en-US')}. Upload a smaller folder, or pack it into an archive first.`
        return { t: 'refused', id, error: { code: 'limited', reason: 'tooBig', message }, upload: true }
      }
      const checked: UploadAsk['files'] = []
      for (const f of files as unknown[]) {
        if (!isObj(f) || typeof f.path !== 'string' || f.path.length > MAX_PATH || !(f.file instanceof File)) return bad
        checked.push({ path: f.path, file: f.file })
      }
      return { t: 'upload', id, folder, files: checked }
    }
    case 'height':
      return typeof x.px === 'number' && Number.isInteger(x.px) && x.px > 0 && x.px <= MAX_HEIGHT ? { t: 'height', px: x.px } : null
    case 'act': {
      if (!wireId(x.id)) return null
      const id = x.id
      const bad: FromPage = { t: 'refused', id, error: { code: 'badParams' } }
      const tooBig: FromPage = { t: 'refused', id, error: { code: 'limited', reason: 'tooBig' } }
      if (!isObj(x.act)) return bad
      const a = x.act
      if (a.kind === 'open') return typeof a.url === 'string' ? { t: 'act', id, act: { kind: 'open', url: a.url } } : bad
      if (a.kind === 'copy') {
        if (typeof a.text !== 'string') return bad
        return a.text.length <= MAX_COPY ? { t: 'act', id, act: { kind: 'copy', text: a.text } } : tooBig
      }
      if (a.kind === 'sendToAgent') {
        if (a.text !== undefined && typeof a.text !== 'string') return bad
        // The line typed after the text: its rules are the daemon's, which refuses the send for a bad one.
        if (a.typed !== undefined && typeof a.typed !== 'string') return bad
        if (a.to !== undefined && !wireId(a.to)) return bad
        const text = a.text as string | undefined
        if (text !== undefined && (text.length > MAX_SEND || utf8.encode(text).length > MAX_SEND)) return tooBig
        const typed = a.typed as string | undefined
        return {
          t: 'act',
          id,
          act: { kind: 'sendToAgent', ...(text !== undefined ? { text } : {}), ...(typed !== undefined ? { typed } : {}), ...(a.to !== undefined ? { to: a.to as number } : {}) },
        }
      }
      return bad
    }
    default:
      return null
  }
}

/** The frame as the channel needs it: its window, and its loads. */
export interface FrameLike {
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void } | null
  addEventListener(type: 'load', listener: () => void): void
  removeEventListener(type: 'load', listener: () => void): void
}

/** Where a page's ready arrives: the client's own window. */
export interface Inbox {
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (e: MessageEvent) => void): void
}

/** How long the browser's word of a press may take from a frame's process to this window's, and the word of the page that
 * had the keys before. In WebKit that one came up to 111 ms late on a Mac with little to do, and 257 ms on a busy one
 * (2026-12-27). A press no word comes for is rare: a page tells of no key that is no act by itself. */
const PRESS_LATE_MS = 500
/** For how long after the first message that a press brought another one may be of the same press. */
const SAME_PRESS_MS = 50
/** How soon after an act was used up the page's own process knows it too. */
const USED_MS = 40
/** How often to look whether it came. */
const PRESS_LOOK_MS = 4
/** How long the person may look for the files. */
const PICK_MS = 15 * 60_000

/** What a page sent, and when it came. `word`: whether the person had just acted in that very page as it was sent, by the browser;
 * undefined in one that does not say, null where the page did not ask for it. A page cannot make it up, nor get it by a press elsewhere. */
type Heard = [data: unknown, at: number, word: boolean | null | undefined]

export interface ChannelOptions {
  frame: FrameLike
  nonce: string
  /** The page's first state, read when the port is handed over (the size and theme of that moment). */
  init: () => Init
  /** A checked message from the page, stamped with the client's own reading of the person's activation; `act`: which act of
   * theirs a message for the backend belongs to. Of a link, a picture to save and an upload `gesture` says that an act of the
   * person's goes with it, which no other of these has had. For the first two it is surely one made in this very page, and no link in
   * the browser (`open`) was asked for with it: "no" is where the person is asked. A message to the backend takes nothing from them:
   * a page may send one with every key, and what its backend does with the act is the daemon's to allow. */
  onMessage: (m: FromPage, gesture: boolean, act?: number) => void
  /** The frame loaded a second time: the page went to another address. */
  onLeft: () => void
  /** The port was handed over: the page holds its first state. */
  onReady?: () => void
  /** Whether nothing the page's plugin may do with a click asks the browser for it (`Acts.of`). */
  clickEnds?: () => boolean
  inbox?: Inbox
  activation?: Activation
  /** Whether the frame has the focus: a click in the page focuses its frame, one on core's chrome does not. By default,
   * as `hasKeys` finds it. */
  focused?: () => boolean
  /** Whether the person's last act was surely made in this page, where the browser does not say so with its message; `actedIn`. */
  actedIn?: () => boolean
  /** Whether a press told of `at` crossed with this window's own move of the keys, and they are back (`crossed`). */
  crossed?: (at: number) => boolean
}

export interface Channel {
  /** Sends on the port; before the page is ready, nothing is sent (the host keeps its state for `init`). */
  send(m: ToPage, transfer?: Transferable[]): void
  readonly ready: boolean
  /** Ends the channel: the listeners go, the port closes. With `lingerMs`, what the page sent before still comes. */
  close(lingerMs?: number): void
}

export function openChannel(o: ChannelOptions): Channel {
  const inbox: Inbox = o.inbox ?? (globalThis as unknown as Inbox)
  let port: MessagePort | null = null
  let handed = false
  let loads = 0
  let closed = false
  /** Until when the files that the person is choosing may come without another question. */
  let picking = -Infinity
  /** Until when what the page sends is for a press it told of. What it sends by itself is never one that crossed with the keys: the
   * browser may speak of a key typed where they went. */
  let answers = -Infinity
  /** What the page sent after a press that this window does not know of yet: it waits for that, in order. */
  let held: { all: Heard[]; timer: number } | null = null
  let hear: ((...a: Heard) => void) | null = null
  /** When an act of this page's was used up: until the page says something without one, what it sends may be from before that. */
  let usedAt = -Infinity
  /** Once the browser speaks of it no more: with the answer, where the act was left for the system's app. */
  const tellUsed = () => {
    if (usedAt !== -Infinity && !gesture(o.activation)) setTimeout(() => port?.postMessage({ t: 'used' } satisfies ToPage), USED_MS)
  }
  const release = () => {
    if (held === null) return
    const { all, timer } = held
    held = null
    clearTimeout(timer)
    // One of them may be another such press, and hold the rest.
    for (const one of all) hear?.(...one)
  }

  const onReady = (e: MessageEvent) => {
    if (handed || closed) return
    const win = o.frame.contentWindow
    // The frame's own window, and its nonce: anything else gets nothing.
    if (win === null || e.source !== win) return
    const d: unknown = e.data
    if (!isObj(d) || d.type !== 'al-ready' || d.nonce !== o.nonce) return
    handed = true
    const focused = o.focused ?? (() => hasKeys(o.frame))
    const ch = new MessageChannel()
    port = ch.port1
    const back = o.crossed ?? ((at: number) => crossed(o.frame, at))
    const known = (at: number) => gesture(o.activation) && (focused() || back(at))
    const inPage = o.actedIn ?? (() => actedIn(o.frame, o.activation))
    /** Waits until this window knows of the press that the page told of `at`, or for as long as that may take; then `then`. */
    const hold = (at: number, then?: () => void, knows = () => known(at)) => {
      const all: Heard[] = []
      const look = () => {
        if (!closed && !knows() && performance.now() - at < PRESS_LATE_MS) return void (held = { all, timer: window.setTimeout(look, PRESS_LOOK_MS) })
        then?.()
        release()
      }
      look()
    }
    hear = (data, at, word) => {
      const msg = readPage(data)
      // Where the keys are is what the others wait for.
      if (held !== null) return msg?.t === 'here' ? o.onMessage(msg, false) : void held.all.push([data, at, word])
      if (word === false) usedAt = -Infinity
      if (msg === null) return
      // A gesture is the person's activation with this page's frame focused: the window stays active for seconds after a
      // click anywhere in it, and only a click in the page counts for the page. A link and a picture have a stricter rule,
      // below.
      if (msg.t === 'acted') answers = Infinity
      const here = focused() || ((msg.t === 'acted' || (msg.t === 'msg' && at <= answers)) && known(at))
      if (msg.t === 'msg') answers = Math.min(answers, at + SAME_PRESS_MS)
      const active = here && gesture(o.activation)
      if (msg.t === 'acted') {
        // Counted now, while the browser still says it.
        if (active) acts.pressed()
        else hold(at, () => known(at) && acts.pressed())
        return
      }
      if (msg.t === 'picks') {
        const take = (late: boolean) => {
          if (acts.take(focused() && gesture(o.activation))) picking = performance.now() + PICK_MS
          else if (!late) setTimeout(take, PRESS_LATE_MS + 20, true)
        }
        return take(false)
      }
      if (msg.t === 'upload' || (msg.t === 'refused' && msg.upload)) {
        const chosen = performance.now() < picking
        picking = -Infinity
        return o.onMessage(msg, chosen || acts.take(active))
      }
      if (msg.t === 'follow' || msg.t === 'addPicture') {
        const stamped = word === true && at - usedAt > ACTIVE_MS
        const surely = word === undefined ? inPage : () => stamped && gesture(o.activation)
        const go = () => {
          // A file the link leads to may go to the system's app, whose door asks the browser for the act too.
          const good = surely() && acts.follow(msg.t === 'follow' && openInSystem !== null)
          o.onMessage(msg, good)
          if (!good) return
          usedAt = performance.now()
          tellUsed()
        }
        // This window may hear of the act a moment later than of the message. Not where the browser said "no" with it, nor where the
        // page may only not know yet that its act is used up: the next one that this window hears of would then count for it.
        return word === undefined || (stamped && at - acts.spentAt > USED_MS) ? hold(at, go, surely) : go()
      }
      if (here && msg.t === 'act' && msg.act.kind === 'open') {
        const { act, good } = acts.opens(active)
        return act === undefined ? o.onMessage(msg, good) : o.onMessage(msg, good, act)
      }
      const effect = msg.t === 'act' && msg.act.kind !== 'sendToAgent'
      const act = !here ? undefined : msg.t === 'msg' ? acts.of(active, o.clickEnds?.()) : effect ? acts.of(active) : undefined
      if (act === undefined) o.onMessage(msg, active)
      else o.onMessage(msg, active, act)
      // The keys came with a press, and the page that had them may not have said yet that they left.
      if (msg.t === 'here' && msg.here && !here) hold(at)
    }
    port.addEventListener('message', (m) => {
      const { userActivation: word } = m as MessageEvent & { userActivation?: UserActivation | null }
      hear?.(m.data, performance.now(), word && word.isActive)
    })
    port.start()
    // The init goes first, queued on the port before the page holds it.
    port.postMessage({ t: 'init', ...o.init() } satisfies ToPage)
    // The nonce again, so the page knows the port is its window's answer to its own ready.
    win.postMessage({ type: 'al-port', nonce: o.nonce }, '*', [ch.port2])
    o.onReady?.()
  }
  const onLoad = () => {
    loads += 1
    if (loads > 1 && !closed) {
      close()
      o.onLeft()
    }
  }
  const close = (lingerMs = 0) => {
    if (closed) return
    closed = true
    release()
    inbox.removeEventListener('message', onReady)
    o.frame.removeEventListener('load', onLoad)
    const last = port
    port = null
    if (lingerMs > 0 && last) setTimeout(() => last.close(), lingerMs)
    else last?.close()
  }
  inbox.addEventListener('message', onReady)
  o.frame.addEventListener('load', onLoad)
  return {
    send(m, transfer = []) {
      port?.postMessage(m, transfer)
      if (m.t === 'done') tellUsed()
    },
    get ready() {
      return port !== null
    },
    close,
  }
}
