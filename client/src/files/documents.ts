// What the window keeps of the texts its files' pages show and change (ADR 0056). A page is thrown away at any lost
// connection and when more than six are hidden, so the typed text is the window's from the moment it is handed over. It
// is kept per file, by its project and path, and never by its pane: a pane goes on to other files, and a text typed into
// one must not land in the next.
//
// One text goes to the disk at a time, over the version the last one made. The disk is never written on a guess: when an
// answer is missing, or says that the file is another, the file is read and what is there decides. A text of somebody
// else's under the typed one is a conflict, and nothing is saved until the person chose.

import type { FileInfo, FilesReadResult, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { appWindow } from '@agentloft/sdk/bridge.ts'
import { refusalWords } from '../main/actions.ts'
import type { FileAnswer, PageEdits, PageSide } from '../plugins/pageFile.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { toast } from '../ui/toast.tsx'
import { readFile, type FileRead } from './bytes.ts'
import { openDrafts, type Draft, type Drafts } from './drafts.ts'
import { held } from './held.ts'
import { parts } from './names.ts'
import { saveText } from './saving.ts'
import { within } from './within.ts'

/** The wait between the last edit and its save. */
export const SAVE_AFTER = 1000
/** How long "Changed on disk just now" is true. */
const JUST_NOW = 8000
/** How long a page has to hand over what is typed in it; it does so at once, unless it hangs. */
const HAND_OVER = 300
/** How long a close waits for the save before it asks the person. */
const CLOSING = 5000
/** What a page sent before it went still arrives for this long. */
export const LINGER = 1000
/** The tries of one save: the pane moved on, the daemon was busy, an answer was lost. */
const TRIES = 4
/** How long what a page still sends counts for nothing, once the person closed its pane. */
const SHUT = 5000

/** The file as it was on disk once. `text` is null for one that is not text. */
export interface Version {
  revision: string
  text: string | null
  is: FilesReadResult
}

/** Two texts, and the person has to say which: theirs, or what is on disk ('gone': no file). */
export interface Conflict {
  disk: Version | 'gone'
  /** The name of a file beside it that holds a second text of somebody's. */
  other: string | null
  /** The person's text comes from an earlier window, from this time (ms since the epoch). */
  draft: number | null
  /** It was typed over a text that was gone by then: the disk may say anything, only a choice ends this. */
  unseen?: boolean
}

/** A file's text as its pane says it. A new object for each change. */
export interface DocView {
  /** What the person has. */
  text: string
  /** What it was typed over. */
  base: Version
  /** Not on the disk yet. */
  unsaved: boolean
  conflict: Conflict | null
  /** Why the last save did not go through. */
  failed: string | null
  /** There is no copy of the unsaved text outside this window's memory. */
  loose: boolean
  /** The person closes the pane, and the text is not saved. */
  asking: boolean
  said: 'saved' | 'changed' | null
  /** The person asked to save, and typed nothing since. */
  asked: boolean
}

const nothing = () => {}

/** Line ends apart: the daemon keeps the file's own. */
const plain = (s: string) => (s.includes('\r') ? s.replace(/\r\n?/g, '\n') : s)
export const same = (a: string | null, b: string | null) => a !== null && b !== null && (a === b || plain(a) === plain(b))

/** A text as a file made anew has it: the daemon has no older one to take the line ends and the mark from. */
export function whole(text: string, was: FilesReadResult['text']): string {
  const lines = was?.lineEnds === 'crlf' ? plain(text).replaceAll('\n', '\r\n') : text
  return was?.bom ? `\ufeff${lines}` : lines
}

interface Link {
  /** Later pages have higher ones. */
  n: number
  page: PageSide
  writes: boolean
  ended: boolean
  /** When the person closed the pane, with everything in it saved or given up. */
  shut: number
}

interface Doc {
  readonly project: ProjectId
  readonly path: string
  base: Version
  text: string
  /** The number of the text the pages show: a new one each time it is replaced by another than theirs. */
  at: number
  conflict: Conflict | null
  failed: string | null
  said: DocView['said']
  asking: boolean
  /** The page that typed last. */
  by: Link | null
  asked: boolean
  /** Texts that were sent and never answered: found on the disk, they are the person's own. */
  sent: string[]
  /** The file is gone, and the person wants it back. */
  anew: boolean
  /** Its text is on its way to the disk. */
  saving: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  /** Jobs on the disk, one after another. */
  jobs: Promise<unknown>
  draft: 'none' | 'kept' | 'failed'
  /** The text the draft has. */
  stored: string | null
  /** The person has heard that no pane can be opened for it. */
  told: boolean
  /** The draft that is written next; null while none waits. */
  drafting: Promise<void> | null
  view: DocView | null
}

export interface DocumentsDeps {
  drafts?: Drafts
  fetch?: typeof globalThis.fetch
  pause?: (ms: number) => Promise<void>
}

export class Documents {
  readonly #session: Session
  readonly #drafts: Drafts
  readonly #d: DocumentsDeps
  readonly #docs = new Map<string, Doc>()
  readonly #links = new Map<string, Set<Link>>()
  readonly #listeners = new Set<() => void>()
  /** The numbers of this window's own saves on this connection. */
  readonly #mine = new Set<number>()
  #at = 0
  #pages = 0
  #model: unknown = null

  constructor(session: Session, d: DocumentsDeps = {}) {
    this.#session = session
    this.#d = d
    this.#drafts = d.drafts ?? openDrafts()
    let off = nothing
    const live = (c: LiveClient | null) => {
      off()
      this.#mine.clear()
      this.#model = null
      off = c
        ? c.on('files.changed', (e) => {
            if (e.save !== undefined && this.#mine.has(e.save)) return
            const f = session.getView().model?.files[e.file]
            const doc = f?.generation === e.generation ? this.#docs.get(keyOf(f)) : undefined
            if (doc) void this.#look(doc)
          })
        : nothing
      // What the file is now decides how a save goes on that was cut off.
      for (const doc of this.#docs.values()) if (c) void this.#look(doc)
      this.#panes()
      this.#changed()
    }
    session.onClient(live)
    live(session.client)
    session.subscribe(() => this.#panes())
  }

  // ---- for the pane ------------------------------------------------------------------------------------------------

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l)
    return () => void this.#listeners.delete(l)
  }

  /** What there is to say of a file's text; null when the window keeps none. */
  view(f: Pick<FileInfo, 'project' | 'path'>): DocView | null {
    const doc = this.#docs.get(keyOf(f))
    if (!doc) return null
    return (doc.view ??= {
      text: doc.text,
      base: doc.base,
      unsaved: unsaved(doc),
      conflict: doc.conflict,
      failed: doc.failed,
      loose: unsaved(doc) && doc.draft === 'failed',
      asking: doc.asking,
      said: doc.said,
      asked: doc.asked,
    })
  }

  /** Whether this window made the save of this number. */
  own = (save: number | undefined): boolean => save !== undefined && this.#mine.has(save)

  /** Saves now. `asked`: by the person's key, not because they left. In a conflict only their choice saves; a draft over
   * the version it was typed over is none to them, so their key is enough. */
  save(f: Pick<FileInfo, 'project' | 'path'>, asked = true): void {
    const doc = this.#docs.get(keyOf(f))
    if (!doc) return
    if (asked) {
      doc.asked = true
      this.#changed(doc)
    }
    const c = doc.conflict
    if (asked && c?.draft && c.disk !== 'gone' && c.disk.revision === doc.base.revision) void this.keepMine(f, c.disk)
    else void this.#saveNow(doc)
  }

  /** The person's text goes over `shown`, the version they were shown, and over no later one; 'gone' makes the file
   * again. Whether it is on the disk. */
  async keepMine(f: Pick<FileInfo, 'project' | 'path'>, shown: Version | 'gone'): Promise<boolean> {
    const doc = this.#docs.get(keyOf(f))
    if (!doc?.conflict) return false
    if (shown === 'gone') doc.anew = true
    else doc.base = shown
    doc.conflict = null
    doc.failed = null
    doc.sent = []
    this.#changed(doc)
    await this.#saveNow(doc)
    // The same text is on the disk already.
    if (!unsaved(doc) && !doc.conflict) this.#settled(doc)
    return !unsaved(doc) && !doc.conflict
  }

  /** The person gives their text up for the one on disk. */
  take(f: Pick<FileInfo, 'project' | 'path'>): void {
    const doc = this.#docs.get(keyOf(f))
    const disk = doc?.conflict?.disk
    if (!doc || !disk || disk === 'gone') return
    doc.conflict = null
    doc.failed = null
    doc.sent = []
    doc.said = null
    // One that is not text any more: the pane shows what it is, and a page reads it anew.
    this.#replace(doc, { ...disk, text: disk.text ?? '' })
    void this.#undraft(doc)
  }

  /** The person closes the pane without saving, or goes back to it. */
  answer(f: Pick<FileInfo, 'project' | 'path'>, close: boolean): void {
    const doc = this.#docs.get(keyOf(f))
    if (!doc) return
    doc.asking = false
    if (!close) return this.#changed(doc)
    this.#shut(doc)
    doc.anew = false
    doc.sent = []
    clearTimeout(doc.timer)
    const disk = doc.conflict?.disk
    doc.conflict = null
    doc.failed = null
    // The page has the file's own text again: should the pane stay after all, nothing in it looks kept that is not.
    this.#replace(doc, disk && disk !== 'gone' ? disk : doc.base)
    void this.#undraft(doc)
  }

  /** The file is not there: whether an earlier window left a text for it, which the pane then offers. */
  async gone(f: Pick<FileInfo, 'project' | 'path'>): Promise<void> {
    if (this.#docs.has(keyOf(f))) return
    const d = await this.#drafts.claim(f.project, f.path)
    if (!d) return
    if (this.#docs.has(keyOf(f))) return this.#drafts.leave(d)
    const is: FilesReadResult = { size: 0, revision: d.revision, text: { utf8: true, lineEnds: d.lineEnds, bom: d.bom } }
    const doc = this.#made(f, { revision: d.revision, text: null, is })
    this.#offer(doc, d, 'gone')
  }

  // ---- for the page ------------------------------------------------------------------------------------------------

  /** A page of this file's opener, for as long as it lives. */
  open(f: Pick<FileInfo, 'project' | 'path'>, writes: boolean, page: PageSide): PageEdits {
    const key = keyOf(f)
    const link: Link = { n: ++this.#pages, page, writes, ended: false, shut: 0 }
    const links = this.#links.get(key) ?? new Set()
    this.#links.set(key, links.add(link))
    return {
      edited: (text, at) => {
        const doc = this.#docs.get(key)
        // It has been given no such text: nothing it could have typed over.
        if (doc && writes && at <= doc.at) this.#edited(doc, link, text, at)
      },
      save: (asked) => writes && this.save(f, asked),
      end: () => {
        link.ended = true
        setTimeout(() => {
          links.delete(link)
          if (links.size) return
          if (this.#links.get(key) === links) this.#links.delete(key)
          const doc = this.#docs.get(key)
          if (doc) this.#letGo(doc)
        }, LINGER)
      },
    }
  }

  /** The file for its page: what the person typed and is not saved, else what is on disk now. `read` hears what the text
   * is made of. */
  async text(f: Pick<FileInfo, 'id' | 'generation' | 'project' | 'path'>, writes: boolean, signal: AbortSignal, read: (is: FilesReadResult) => void): Promise<FileAnswer | FileRead> {
    const kept = () => {
      const doc = this.#docs.get(keyOf(f))
      if (!doc || !(doc.conflict || doc.saving || doc.sent.length || unsaved(doc))) return null
      read(doc.base.is)
      return { text: doc.text, at: doc.at }
    }
    const had = kept()
    if (had) return had
    const base = this.#docs.get(keyOf(f))?.base
    const got = await this.#read(f, signal)
    if (signal.aborted) return got.kind === 'text' ? { kind: 'stale' } : got
    // Typed meanwhile by a page that is on its way out.
    const now = kept()
    if (now || got.kind !== 'text') return now ?? got
    // Saved or read meanwhile: what was read here may be the older one.
    if (this.#docs.get(keyOf(f))?.base !== base) return this.text(f, writes, signal, read)
    const v: Version = { revision: got.is.revision, text: got.text, is: got.is }
    const doc = this.#docs.get(keyOf(f)) ?? this.#made(f, v)
    this.#replace(doc, v)
    if (writes && !got.is.readOnly) {
      const d = await this.#drafts.claim(f.project, f.path)
      // Typed in meanwhile, or let go: the next one that opens the file offers it.
      if (d && (unsaved(doc) || doc.conflict || this.#docs.get(keyOf(f)) !== doc)) await this.#drafts.leave(d)
      else if (d && same(d.text, doc.base.text)) await this.#drafts.remove(f.project, f.path)
      else if (d) this.#offer(doc, d, doc.base)
    }
    read(got.is)
    return { text: doc.text, at: doc.at }
  }

  // ---- for the window ----------------------------------------------------------------------------------------------

  /** Before a pane closes: null when nothing is kept of its file, else whether all of it is on the disk now. When it is
   * not, the pane asks the person. */
  closing(pane: { file: number; generation: number }): Promise<boolean> | null {
    const f = this.#session.getView().model?.files[pane.file]
    if (!f || f.generation !== pane.generation || !this.#docs.has(keyOf(f))) return null
    return (async () => {
      await this.#handOver(keyOf(f))
      const doc = this.#docs.get(keyOf(f))
      if (!doc) return true
      const open = () => doc.conflict !== null || unsaved(doc)
      if (open() && !doc.conflict) await within(this.#saveNow(doc), CLOSING)
      if (!open()) {
        this.#shut(doc)
        return true
      }
      doc.asking = true
      this.#changed(doc)
      return false
    })()
  }

  /** Before the window goes: everything typed is taken over, saved where it can be, and else kept as a draft. */
  async leaving(): Promise<void> {
    await Promise.all([...this.#links.keys()].map((k) => this.#handOver(k)))
    await Promise.all(
      [...this.#docs.values()].map(async (doc) => {
        // A draft that could not be written is tried once more: there may be room by now.
        const draft = async () => {
          await doc.drafting
          if (doc.draft !== 'failed') return
          this.#keepDraft(doc)
          await doc.drafting
        }
        await Promise.all([this.#saveNow(doc), draft()])
      }),
    )
  }

  /** Whether closing the window now would lose something typed. */
  loose(): boolean {
    return [...this.#docs.values()].some((d) => unsaved(d) && (d.draft !== 'kept' || d.stored !== d.text))
  }

  // ---- inside ------------------------------------------------------------------------------------------------------

  #made(f: Pick<FileInfo, 'project' | 'path'>, base: Version): Doc {
    const doc: Doc = {
      project: f.project,
      path: f.path,
      base,
      text: base.text ?? '',
      at: ++this.#at,
      conflict: null,
      failed: null,
      said: null,
      asking: false,
      asked: false,
      by: null,
      sent: [],
      anew: false,
      saving: false,
      timer: undefined,
      jobs: Promise.resolve(),
      draft: 'none',
      stored: null,
      told: false,
      drafting: null,
      view: null,
    }
    this.#docs.set(keyOf(f), doc)
    return doc
  }

  /** Something the panes say has changed. */
  #changed(doc?: Doc): void {
    if (doc) doc.view = null
    else for (const d of this.#docs.values()) d.view = null
    for (const l of this.#listeners) l()
  }

  /** One that no page shows, with nothing of the person's in it, is read anew when it is opened again. */
  #letGo(doc: Doc): void {
    if (unsaved(doc) || doc.conflict || doc.saving || doc.sent.length || this.#links.has(keyOf(doc)) || this.#docs.get(keyOf(doc)) !== doc) return
    clearTimeout(doc.timer)
    this.#docs.delete(keyOf(doc))
  }

  #linksOf(doc: Doc): Link[] {
    return [...(this.#links.get(keyOf(doc)) ?? [])].filter((l) => !l.ended)
  }

  #shut(doc: Doc): void {
    for (const l of this.#links.get(keyOf(doc)) ?? []) l.shut = Date.now()
  }

  /** The person just closed the pane this page was in. */
  #closed(link: Link | null): boolean {
    return link !== null && link.shut > 0 && Date.now() - link.shut < SHUT
  }

  /** What a page sent once the person had closed its pane: the file does not open again for it. */
  #forget(doc: Doc): void {
    clearTimeout(doc.timer)
    doc.conflict = null
    doc.failed = null
    doc.sent = []
    doc.anew = false
    this.#replace(doc, doc.base)
    void this.#undraft(doc)
  }

  /** The pages show the text the document has now. */
  #push(doc: Doc, but?: Link): void {
    for (const l of this.#linksOf(doc)) if (l !== but) l.page.change(doc.text, doc.at)
  }

  /** Nothing of the person's is in the way: the document is this version. */
  #replace(doc: Doc, v: Version): void {
    const another = !same(v.text, doc.text)
    doc.base = v
    doc.text = v.text ?? ''
    if (another) {
      doc.at = ++this.#at
      doc.by = null
      this.#push(doc)
    }
    this.#changed(doc)
  }

  /** A text an earlier window left: the person says whether it goes to the disk. */
  #offer(doc: Doc, d: Draft, disk: Conflict['disk']): void {
    if (disk !== 'gone' && disk.revision !== d.revision) doc.base = { ...disk, revision: d.revision }
    doc.text = d.text
    doc.at = ++this.#at
    doc.conflict = { disk, other: null, draft: d.time }
    doc.draft = 'kept'
    doc.stored = d.text
    this.#push(doc)
    this.#changed(doc)
  }

  #edited(doc: Doc, link: Link, text: string, at: number): void {
    // A page on its way out, and the one that took its place was typed in since: the later text stands.
    if (link.ended && doc.by !== null && doc.by.n > link.n) return
    if (this.#closed(link) && (link.ended || !this.#pane(doc))) return
    const older = at !== doc.at
    const first = !unsaved(doc)
    doc.by = link
    doc.text = text
    doc.said = null
    doc.asked = false
    if (older) {
      // Typed over a text the page did not have any more by the time it was handed over: what took its place is on the
      // disk, and the person has not seen it.
      if (!doc.conflict && unsaved(doc)) doc.conflict = { disk: doc.base, other: null, draft: null, unseen: true }
      doc.at = ++this.#at
      this.#push(doc)
    } else this.#push(doc, link)
    this.#changed(doc)
    if (!unsaved(doc) && !doc.conflict && !doc.saving) {
      clearTimeout(doc.timer)
      doc.failed = null
      return void this.#undraft(doc)
    }
    this.#keepDraft(doc)
    if (first) {
      // Typing makes a preview a tab that stays. When another window was faster, #panes opens the file again.
      const f = this.#pane(doc)
      if (f?.preview) this.#session.call('files.keep', { file: f.id, generation: f.generation }).catch(() => {})
    }
    this.#panes(doc)
    this.#soon(doc)
  }

  #soon(doc: Doc): void {
    clearTimeout(doc.timer)
    doc.timer = setTimeout(() => void this.#saveNow(doc), SAVE_AFTER)
  }

  /** Keeps the draft what the document is, until both agree; of the texts that wait, only the last is written. */
  #keepDraft(doc: Doc): void {
    doc.drafting ??= (async () => {
      // The text as it is when its turn comes.
      await Promise.resolve()
      let had = null as { text: string; revision: string } | null
      for (;;) {
        const { text, base } = doc
        if ((!unsaved(doc) && !doc.conflict) || this.#docs.get(keyOf(doc)) !== doc) {
          // Saved while it was written, or the person closed it without: nobody else takes it away then.
          if (doc.draft === 'none') break
          had = null
          await this.#undraft(doc)
          continue
        }
        // Typed over a text the person never saw: no version, so the next window never calls the file unchanged.
        const revision = doc.conflict?.unseen ? '' : base.revision
        if (had?.text === text && had.revision === revision) break
        had = { text, revision }
        const of = base.is.text
        const kept = await this.#drafts.put({ project: doc.project, path: doc.path, text, revision, lineEnds: of?.lineEnds ?? 'lf', bom: of?.bom ?? false, time: Date.now() })
        const was = doc.draft
        doc.draft = kept ? 'kept' : 'failed'
        if (kept) doc.stored = text
        if (was !== doc.draft) this.#changed(doc)
      }
      doc.drafting = null
    })()
  }

  async #undraft(doc: Doc): Promise<void> {
    if (doc.draft === 'none' && !doc.drafting) return
    doc.draft = 'none'
    doc.stored = null
    await this.#drafts.remove(doc.project, doc.path)
  }

  /** The disk has the person's text. */
  #settled(doc: Doc): void {
    doc.conflict = null
    doc.failed = null
    doc.asking = false
    doc.sent = []
    doc.anew = false
    doc.told = false
    doc.said = 'saved'
    clearTimeout(doc.timer)
    this.#changed(doc)
    void this.#undraft(doc)
    this.#letGo(doc)
  }

  /** Each page of a file hands over what is typed in it. */
  async #handOver(key: string): Promise<void> {
    await within(Promise.all([...(this.#links.get(key) ?? [])].filter((l) => l.writes && !l.ended).map((l) => l.page.flush())), HAND_OVER)
  }

  #job(doc: Doc, job: () => Promise<void>): Promise<void> {
    const p = doc.jobs.then(job)
    // A job's own failures are its result; anything else must not stop the next.
    doc.jobs = p.catch(() => {})
    return p
  }

  #saveNow(doc: Doc): Promise<void> {
    clearTimeout(doc.timer)
    return this.#job(doc, () => this.#save(doc))
  }

  #look(doc: Doc): Promise<void> {
    return this.#job(doc, async () => {
      await this.#settle(doc, null)
      await this.#save(doc)
    })
  }

  #pane(f: Pick<FileInfo, 'project' | 'path'>): FileInfo | null {
    const files = this.#session.getView().model?.files ?? {}
    return Object.values(files).find((x) => x.project === f.project && x.path === f.path) ?? null
  }

  /** A pane that another window closed, or gave to the next file, while something typed in it is not saved: the file opens
   * again. Asked at each change of the model. */
  #panes(one?: Doc): void {
    const model = this.#session.getView().model
    if (!model || (!one && this.#model === model)) return
    this.#model = model
    for (const doc of one ? [one] : this.#docs.values()) {
      if (unsaved(doc) && this.#closed(doc.by) && !this.#pane(doc)) this.#forget(doc)
      else if ((unsaved(doc) || doc.conflict) && !doc.saving && this.#session.client && !this.#pane(doc)) void this.#job(doc, async () => void ((unsaved(doc) || doc.conflict) && (await this.#home(doc))))
    }
  }

  /** The pane its text is saved through. Null: there is none, and the document says why. */
  async #home(doc: Doc): Promise<{ file: number; generation: number } | null> {
    const f = this.#pane(doc)
    if (f) return { file: f.id, generation: f.generation }
    const { name } = parts(doc.path)
    // Said once: each change of the model asks again.
    const tell = (words: string) => {
      if (!doc.told) toast(words, { error: true, ms: 15_000 })
      doc.told = true
    }
    // Its project is gone, and there is no window to show it in.
    if (!this.#session.getView().model?.projects.some((p) => p.id === doc.project)) {
      tell(`The project of ${name} was removed: the text you typed in it is not saved.`)
      return null
    }
    try {
      const { file } = await this.#session.call('files.open', { project: doc.project, path: doc.path, keep: true })
      // The model hears of it before or after the answer.
      for (let n = 0; n < 100 && !this.#pane(doc); n++) await new Promise((r) => setTimeout(r, 20))
      doc.told = false
      toast(`${name} was closed or replaced while you typed in it. It is open again, with your text.`, { ms: 8000 })
      held.show?.(doc.project, file.id)
      return { file: file.id, generation: file.generation }
    } catch (e) {
      if (!this.#session.client) return null
      doc.failed = refusalWords(e)
      tell(`Your text in ${name} is not saved. ${doc.failed} This window keeps it: once ${name} opens again, it is there.`)
      this.#changed(doc)
      return null
    }
  }

  #read(f: { id: number; generation: number }, signal: AbortSignal): Promise<FileRead> {
    const { fetch, pause } = this.#d
    return readFile(f, { call: (m, p) => this.#session.call(m, p), ...(fetch ? { fetch } : {}), ...(pause ? { pause } : {}) }, signal, 'text')
  }

  /** Reads the file, and decides by what is there. `other`: the last save found a second text of somebody's. */
  async #settle(doc: Doc, other: string | null): Promise<void> {
    const f = this.#pane(doc)
    if (!f) return
    const { base } = doc
    const got = await this.#read(f, new AbortController().signal)
    if (this.#docs.get(keyOf(doc)) !== doc) return
    // A page read it meanwhile, or the person chose.
    if (doc.base !== base) return this.#settle(doc, other)
    const mine = unsaved(doc) || doc.conflict !== null
    switch (got.kind) {
      case 'gone':
        // One the person never changed has nothing to keep: its pane says that it is gone.
        if (!mine) doc.sent = []
        if (!mine || doc.anew) return
        doc.failed = null
        doc.conflict = { disk: 'gone', other: other ?? doc.conflict?.other ?? null, draft: doc.conflict?.draft ?? null, unseen: doc.conflict?.unseen ?? false }
        return this.#changed(doc)
      case 'text':
      case 'other':
        return this.#found(doc, { revision: got.is.revision, text: got.kind === 'text' ? got.text : null, is: got.is }, other)
      case 'restless':
      case 'failed':
        if (!mine) return
        doc.failed = got.kind === 'failed' ? refusalWords(got.error) : 'Something writes to the file all the time.'
        return this.#changed(doc)
      default:
        // The connection dropped, or the pane moved on: both are heard of, and asked again then.
        return
    }
  }

  #found(doc: Doc, v: Version, other: string | null): void {
    const c = doc.conflict
    // An earlier text of the person's own, written though its answer was lost: what they have now goes over it.
    if (!c && other === null && !same(v.text, doc.text) && doc.sent.some((t) => same(v.text, t))) {
      doc.base = v
      doc.anew = false
      return this.#changed(doc)
    }
    if (!unsaved(doc) && !c && other === null) {
      doc.sent = []
      if (v.text === null) return
      const another = !same(v.text, doc.text)
      this.#replace(doc, v)
      if (another) this.#say(doc)
      return
    }
    const second = other ?? c?.other ?? null
    // The person is told of a second text, whatever is under the name now.
    if (second === null && same(v.text, doc.text)) {
      doc.base = v
      return this.#settled(doc)
    }
    const nobodys = same(v.text, doc.base.text) || doc.sent.some((t) => same(v.text, t))
    if (second === null && !c?.draft && !c?.unseen && nobodys) {
      doc.base = v
      doc.conflict = null
      doc.anew = false
      return this.#changed(doc)
    }
    doc.anew = false
    doc.failed = null
    doc.conflict = { disk: v, other: second, draft: c?.draft ?? null, unseen: c?.unseen ?? false }
    this.#changed(doc)
    this.#keepDraft(doc)
  }

  /** "Changed on disk just now", for a while. */
  #say(doc: Doc): void {
    doc.said = 'changed'
    this.#changed(doc)
    const v = doc.base
    setTimeout(() => {
      if (doc.said !== 'changed' || doc.base !== v) return
      doc.said = null
      this.#changed(doc)
    }, JUST_NOW)
  }

  /** Saves the text as it is now. Runs only as a job: never two at once for one file. */
  async #save(doc: Doc): Promise<void> {
    const pause = this.#d.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    for (let n = 1; ; n++) {
      if (this.#docs.get(keyOf(doc)) !== doc || doc.conflict || !(unsaved(doc) || doc.anew) || !this.#session.client) return
      const pane = await this.#home(doc)
      // The text may have changed while the pane opened, and a choice may have been asked for.
      if (!pane || doc.conflict) return
      const { text, base, anew } = doc
      doc.saving = true
      const r = await saveText(pane, anew ? null : base.revision, anew ? whole(text, base.is.text) : text, { call: (m, p) => this.#session.call(m, p), ...(this.#d.fetch ? { fetch: this.#d.fetch } : {}) }, (save) => this.#mine.add(save))
      doc.saving = false
      switch (r.kind) {
        case 'saved':
          doc.base = { revision: r.revision, text, is: { ...base.is, revision: r.revision, size: r.size } }
          doc.anew = false
          doc.failed = null
          doc.sent = []
          if (!unsaved(doc)) this.#settled(doc)
          else {
            // Typed on meanwhile.
            this.#changed(doc)
            this.#keepDraft(doc)
            this.#soon(doc)
          }
          return
        case 'offline':
          return this.#changed(doc)
        case 'failed':
          doc.failed = r.why
          return this.#changed(doc)
        case 'stale':
        case 'lost':
          // A refused text was not written: the same one on the disk is somebody else's.
          if (r.kind === 'lost') doc.sent.push(text)
          else doc.anew = false
          await this.#settle(doc, r.kind === 'stale' ? r.other : null)
          break
        case 'busy':
          await pause(Math.min(3000, r.retryMs))
          break
        case 'moved':
          // The model hears of it in a moment.
          await pause(50)
      }
      if (n >= TRIES && !doc.conflict && unsaved(doc)) {
        doc.failed = 'agentloft did not take the text.'
        return this.#changed(doc)
      }
    }
  }
}

const keyOf = (f: Pick<FileInfo, 'project' | 'path'>) => `${f.project}\n${f.path}`
/** `anew`: a file that is gone and wanted back is not on the disk, whatever its text. */
const unsaved = (doc: Doc) => doc.anew || !same(doc.text, doc.base.text)

const all = new WeakMap<Session, Documents>()

/** The window's texts; `session` lives as long as the window's page, longer than any screen of it. */
export function documentsOf(session: Session): Documents {
  const had = all.get(session)
  if (had) return had
  const docs = new Documents(session)
  all.set(session, docs)
  held.closing = (pane) => docs.closing(pane)
  addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void docs.leaving())
  addEventListener('pagehide', () => void docs.leaving())
  // The app waits for the page before a window goes. Then, there as in a browser, the person is asked only when a close
  // would lose a text. An app too old to ask (it has no `onLeaving`) would only keep its window open without a word.
  appWindow?.onLeaving?.(() => docs.leaving())
  if (!appWindow || appWindow.onLeaving) {
    addEventListener('beforeunload', (e) => {
      if (docs.loose()) e.preventDefault()
    })
  }
  return docs
}
