// What the window keeps of the texts its files' pages show and change (ADR 0056). A page is thrown away at any lost
// connection and when more than six are hidden, so the typed text is the window's from the moment it is handed over. It
// is kept per file, by its project and path, and never by its pane: a pane goes on to other files, and a text typed into
// one must not land in the next. When agentloft renames a file or moves it, its pane says so, and all that is kept of it
// goes along.
//
// One text goes to the disk at a time, over the version the last one made. The disk is never written on a guess: when an
// answer is missing, or says that the file is another, the file is read and what is there decides. A text of somebody
// else's under the typed one is a conflict, and nothing is saved until the person chose. What each thing that happens
// means for the text is in typed.ts; here is what it takes to find out, and to tell the pages, the drafts and the person.

import type { FileInfo, FilesReadResult, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { appWindow } from '@agentloft/sdk/bridge.ts'
import { refusalWords } from '../main/actions.ts'
import type { FileAnswer, PageEdits, PageSide } from '../plugins/pageFile.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { toast } from '../ui/toast.tsx'
import { readFile, type FileRead } from './bytes.ts'
import { exceptOwn, openDrafts, type Draft, type Drafts } from './drafts.ts'
import { notesFollow } from './notes/desk.ts'
import { held } from './held.ts'
import { parts, sameAs } from './names.ts'
import { saveText } from './saving.ts'
import {
  endsDiffer, found, fresh, giveUp, keep, landed, lineEnds, lost, missing, offered, refused, same, take, typed, unsaved,
  type Conflict, type Typed, type Version,
} from './typed.ts'
import { within } from './within.ts'

/** The wait between the last edit and its save. */
export const SAVE_AFTER = 1000
/** How long "Changed on disk just now" is true. */
const JUST_NOW = 8000
/** How long a page has to hand over what is typed in it; it does so at once, unless it hangs. */
const HAND_OVER = 300
/** How long a close waits for the save before it asks the person. */
const CLOSING = 5000
/** How long a page waits for a text an earlier window may have left; one found later is offered over the page's. */
const DRAFT_WAIT = 400
/** How long a text read ahead of its page is kept for it. */
const AHEAD = 10_000
/** What a page sent before it went still arrives for this long. */
const LINGER = 1000
/** The tries of one save: the pane moved on, the daemon was busy, an answer was lost. */
const TRIES = 4
/** How long what a page still sends counts for nothing, once the person closed its pane. */
const SHUT = 5000

export type { Conflict, Version }

/** A file's text as its pane says it. A new object for each change. */
export interface DocView {
  /** What the person has. */
  text: string
  /** What it was typed over. */
  base: Version
  /** Not on the disk yet, or nobody knows. */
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
const plain = (s: string) => s.replace(/\r\n?/g, '\n')

/** A text as a file made anew has it: the daemon has no older one to take the line ends and the mark from. */
export function whole(text: string, was: FilesReadResult['text']): string {
  const lines = was?.lineEnds === 'crlf' ? plain(text).replaceAll('\n', '\r\n') : text
  return was?.bom ? `\ufeff${lines}` : lines
}

/** A file by its path, and by its pane where there is one: the pane knows a new name first. */
type Where = Pick<FileInfo, 'project' | 'path'> & Partial<Pick<FileInfo, 'id' | 'generation'>>

interface Link {
  /** The file its page is for (`keyOf`). */
  key: string
  /** Later pages have higher ones. */
  n: number
  page: PageSide
  writes: boolean
  ended: boolean
  /** When the person closed the pane, with everything in it saved or given up: only for a page that has said so. */
  shut: number
}

interface Doc extends Typed {
  readonly project: ProjectId
  path: string
  /** The number of the text the pages show: a new one each time it is replaced by another than theirs. */
  at: number
  failed: string | null
  said: DocView['said']
  asking: boolean
  /** The page that typed last. */
  by: Link | null
  asked: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  /** Jobs on the disk, one after another. */
  jobs: Promise<unknown>
  /** How many of them are not done. */
  waiting: number
  /** An earlier window's text, as long as nobody typed on in it. */
  offered: Draft | null
  /** What the draft has, and under which name; null while there is none. */
  stored: Kept | null
  /** The names its draft may be under. */
  readonly names: Set<string>
  /** Its pane, as last seen: the draft names it. */
  pane: { file: number; generation: number } | null
  /** The storage did not take the last one. */
  full: boolean
  /** The draft is being written, or taken away. */
  drafting: Promise<void> | null
  /** The person has heard that no pane can be opened for it. */
  told: boolean
  view: DocView | null
}

/** How a save goes on: the file is known, so with what is left to save; not for now; or in a moment, for the connection
 * dropped or the pane moved on, and the window hears of that. */
type Next = 'go' | 'stop' | 'wait'

type Kept = Pick<Draft, 'path' | 'text' | 'revision'>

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
  /** The panes of the model seen last, by their ids. */
  #where = new Map<number, Pick<FileInfo, 'project' | 'path' | 'generation'>>()
  /** Texts read before their pages asked, by the file. */
  readonly #early = new Map<string, { file: number; generation: number; got: Promise<FileRead>; end(): void }>()
  #at = 0
  #pages = 0
  #model: unknown = null
  /** The panes the person closes: until each is gone, or for as long as `SHUT`. */
  readonly #closing = new Map<number, { generation: number; opens: number; stays(): void }>()

  constructor(session: Session, d: DocumentsDeps = {}) {
    this.#session = session
    this.#d = d
    this.#drafts = exceptOwn(d.drafts ?? openDrafts())
    let off = nothing
    const live = (c: LiveClient | null) => {
      off()
      this.#mine.clear()
      for (const e of this.#early.values()) e.end()
      this.#model = null
      off = c
        ? c.on('files.changed', (e) => {
            for (const x of this.#early.values()) if (x.file === e.file) x.end()
            if (e.save !== undefined && this.#mine.has(e.save)) return
            const f = session.getView().model?.files[e.file]
            const doc = f?.generation === e.generation ? this.#docs.get(this.#key(f)) : undefined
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
  view(f: Where): DocView | null {
    const doc = this.#docs.get(this.#key(f))
    if (!doc) return null
    return (doc.view ??= {
      text: doc.text,
      base: doc.base,
      unsaved: unsaved(doc),
      conflict: doc.conflict,
      failed: doc.failed,
      loose: unsaved(doc) && doc.full,
      asking: doc.asking,
      said: doc.said,
      asked: doc.asked,
    })
  }

  /** Whether this window made the save of this number. */
  own = (save: number | undefined): boolean => save !== undefined && this.#mine.has(save)

  /** Saves now. `asked`: by the person's key, not because they left. In a conflict only their choice saves; a draft over
   * the version it was typed over is none to them, so their key is enough, unless the window cannot tell that it was
   * theirs (`sure`). */
  save(f: Where, asked = true, sure = asked): void {
    this.#saveOf(this.#docs.get(this.#key(f)), asked, sure)
  }

  #saveOf(doc: Doc | undefined, asked = true, sure = asked): void {
    if (!doc) return
    if (asked) {
      doc.asked = true
      this.#changed(doc)
    }
    const c = doc.conflict
    if (sure && c?.draft && c.disk !== 'gone' && c.disk.revision === doc.base.revision) void this.keepMine(doc, c.disk)
    else void this.#saveNow(doc)
  }

  /** The person's text goes over `shown`, the version they were shown, and over no later one; 'gone' makes the file
   * again. Whether it is on the disk. */
  async keepMine(f: Where, shown: Version | 'gone'): Promise<boolean> {
    const doc = this.#docs.get(this.#key(f))
    if (!doc?.conflict) return false
    keep(doc, shown)
    doc.offered = null
    doc.failed = null
    this.#changed(doc)
    await this.#saveNow(doc)
    return !unsaved(doc)
  }

  /** The person gives their text up for the one on disk. */
  take(f: Where): void {
    const doc = this.#docs.get(this.#key(f))
    const disk = doc?.conflict?.disk
    if (!doc || !disk || disk === 'gone') return
    doc.failed = null
    doc.said = null
    this.#replace(doc, () => take(doc, disk))
    // A text sent before may have got there since.
    if (unsaved(doc)) void this.#saveNow(doc)
  }

  /** The person closes the pane without saving, or goes back to it. */
  answer(f: Where, close: boolean): void {
    const doc = this.#docs.get(this.#key(f))
    if (!doc) return
    doc.asking = false
    if (!close) return this.#changed(doc)
    this.#shut(this.#links.get(keyOf(doc)))
    // The page has the file's own text again: should the pane stay after all, nothing in it looks kept that is not.
    this.#forget(doc)
  }

  /** The person takes back what they typed: the pages show the file's own text again. */
  undo(f: Where): void {
    const doc = this.#docs.get(this.#key(f))
    if (doc) this.#forget(doc)
  }

  /** The file is not there: whether an earlier window left a text for it, which the pane then offers. */
  async gone(f: Where): Promise<void> {
    if (this.#docs.has(this.#key(f))) return
    const d = await this.#claim(f)
    if (!d) return
    if (this.#docs.has(this.#key(f))) return this.#drafts.leave(d)
    const is: FilesReadResult = { size: 0, revision: d.revision, text: { utf8: true, lineEnds: d.lineEnds, bom: d.bom } }
    const doc = this.#made(f, { revision: d.revision, text: null, is })
    this.#offer(doc, d, 'gone')
  }

  // ---- for the page ------------------------------------------------------------------------------------------------

  /** A page of this file's opener, for as long as it lives. */
  open(f: Where, writes: boolean, page: PageSide): PageEdits {
    const key = this.#key(f)
    const link: Link = { key, n: ++this.#pages, page, writes, ended: false, shut: 0 }
    const links = this.#links.get(key) ?? new Set()
    this.#links.set(key, links.add(link))
    return {
      edited: (text, at) => {
        const doc = this.#docs.get(link.key)
        // It has been given no such text: nothing it could have typed over.
        if (doc && writes && at <= doc.at) this.#edited(doc, link, text, at)
      },
      save: (asked, sure) => writes && this.#saveOf(this.#docs.get(link.key), asked, sure),
      end: () => {
        link.ended = true
        setTimeout(() => {
          const all = this.#links.get(link.key)
          if (!all?.delete(link) || all.size) return
          this.#links.delete(link.key)
          const doc = this.#docs.get(link.key)
          if (doc) this.#letGo(doc)
        }, LINGER)
      },
    }
  }

  /** Reads a file's text for the page that will ask for it, while that page loads. A change on disk meanwhile undoes it. */
  ahead(f: Pick<FileInfo, 'id' | 'generation' | 'project' | 'path'>): void {
    const key = this.#key(f)
    // There is a page already, or a text of the person's: nothing will ask.
    if (this.#links.has(key) || this.#docs.has(key) || this.#early.get(key)?.generation === f.generation) return
    this.#early.get(key)?.end()
    this.#drafts.warm()
    const stop = new AbortController()
    const mine = {
      file: f.id,
      generation: f.generation,
      got: this.#read(f, stop.signal),
      end: () => {
        clearTimeout(timer)
        stop.abort()
        for (const [k, e] of this.#early) if (e === mine) this.#early.delete(k)
      },
    }
    const timer = setTimeout(mine.end, AHEAD)
    this.#early.set(key, mine)
  }

  /** The text read ahead, once; else read now. */
  async #first(f: Pick<FileInfo, 'id' | 'generation' | 'project' | 'path'>, signal: AbortSignal): Promise<FileRead> {
    const early = this.#early.get(this.#key(f))
    if (early?.generation === f.generation) {
      const got = await early.got
      const good = this.#early.get(this.#key(f)) === early && got.kind === 'text'
      early.end()
      if (good) return got
    }
    return this.#read(f, signal)
  }

  /** The file for its page: what the person typed and is not saved, else what is on disk now. `read` hears what the text
   * is made of. */
  async text(f: Pick<FileInfo, 'id' | 'generation' | 'project' | 'path'>, writes: boolean, signal: AbortSignal, read: (is: FilesReadResult) => void): Promise<FileAnswer | FileRead> {
    const kept = () => {
      const doc = this.#docs.get(this.#key(f))
      if (!doc || !unsaved(doc)) return null
      read(doc.base.is)
      return { text: doc.text, at: doc.at }
    }
    const had = kept()
    if (had) return had
    const base = this.#docs.get(this.#key(f))?.base
    const got = await this.#first(f, signal)
    if (signal.aborted) return got.kind === 'text' ? { kind: 'stale' } : got
    // Typed meanwhile by a page that is on its way out.
    const now = kept()
    if (now || got.kind !== 'text') return now ?? got
    // Saved or read meanwhile: what was read here may be the older one.
    if (this.#docs.get(this.#key(f))?.base !== base) return this.text(f, writes, signal, read)
    const v: Version = { revision: got.is.revision, text: got.text, is: got.is }
    const doc = this.#docs.get(this.#key(f)) ?? this.#made(f, v)
    this.#replace(doc, () => take(doc, v))
    if (writes && !got.is.readOnly) {
      const claimed = this.#claim(f).then(async (d) => {
        // Typed in meanwhile, or let go: the next one that opens the file offers it.
        if (d && (unsaved(doc) || this.#docs.get(this.#key(f)) !== doc)) await this.#drafts.leave(d)
        else if (d && same(d.text, doc.base.text, doc.base.is) && !endsDiffer(d.text, d.lineEnds, doc.base)) await this.#drafts.remove(doc.project, doc.path)
        else if (d) this.#offer(doc, d, doc.base)
      })
      // A browser's storage may take seconds: the text does not wait for it.
      await within(claimed, DRAFT_WAIT)
    }
    read(got.is)
    return { text: doc.text, at: doc.at }
  }

  // ---- for the window ----------------------------------------------------------------------------------------------

  /** Before a pane closes: null when nothing is kept of its file, else whether all of it is on the disk now. When it is
   * not, the pane asks the person. From the first moment on nothing more can be typed in it, unless it stays: what the person
   * typed later would be neither saved nor asked about. 'opened': it stays, since the file was opened again meanwhile. */
  closing(pane: { file: number; generation: number }): Promise<boolean | 'opened'> | null {
    const f = this.#session.getView().model?.files[pane.file]
    if (!f || f.generation !== pane.generation || !this.#docs.has(this.#key(f))) return null
    const pages = [...(this.#links.get(this.#key(f)) ?? [])]
    const hold = (on: boolean) => {
      for (const l of pages) if (!l.ended) l.page.hold(on)
    }
    const mine = {
      generation: f.generation,
      opens: f.opens ?? 0,
      stays: () => {
        if (!closes()) return
        this.#closing.delete(pane.file)
        for (const l of pages) l.shut = 0
        hold(false)
      },
    }
    const closes = () => this.#closing.get(pane.file) === mine
    this.#closing.set(pane.file, mine)
    hold(true)
    return (async () => {
      const until = Date.now() + CLOSING
      let said = new Set<Link>()
      // Twice: a key on its way when the page was held is in it by now.
      for (let n = 0; n < 2; n++) {
        // oxlint-disable-next-line no-await-in-loop -- the second time is for what came during the first
        said = await this.#handOver(this.#key(f))
        const doc = this.#docs.get(this.#key(f))
        // oxlint-disable-next-line no-await-in-loop
        if (doc && unsaved(doc) && !doc.conflict) await within(this.#saveNow(doc), Math.max(0, until - Date.now()))
        if (!closes()) return 'opened'
      }
      const doc = this.#docs.get(this.#key(f))
      if (doc && unsaved(doc)) {
        mine.stays()
        doc.asking = true
        this.#changed(doc)
        return false
      }
      // What a page that did not answer has still to say was typed before: the file opens again for it.
      this.#shut(said)
      // The daemon may not answer.
      setTimeout(mine.stays, SHUT)
      return true
    })()
  }

  /** The pane was not closed after all: what its page says counts again, and it can be typed in. */
  stays(file: number): void {
    this.#closing.get(file)?.stays()
  }

  /** Before another opener shows the file: what its page holds is taken over, and saved where it can be. What cannot be
   * stays here and is offered over the next one, as over this one. Answers whether every page that writes gave its text: one
   * that is slow to answer may still hold some. */
  async passing(f: Where): Promise<boolean> {
    const key = this.#key(f)
    const writes = [...(this.#links.get(key) ?? [])].filter((l) => l.writes && !l.ended)
    const said = await this.#handOver(key)
    const doc = this.#docs.get(this.#key(f))
    if (doc && unsaved(doc) && !doc.conflict) await within(this.#saveNow(doc), CLOSING)
    return writes.every((l) => said.has(l) || l.ended)
  }

  /** The same for the file or the folder at `path`, before it is read from the disk for the person: the files whose text is
   * not there all the same. */
  async settled(project: ProjectId, path: string): Promise<string[]> {
    const there = [...this.#docs.values()].filter((d) => d.project === project && (d.path === path || d.path.startsWith(`${path}/`)))
    await Promise.all(there.map((d) => this.passing(d)))
    return there.filter(unsaved).map((d) => d.path)
  }

  /** Before the window goes: everything typed is taken over, saved where it can be, and else kept as a draft. */
  async leaving(): Promise<void> {
    await Promise.all([...this.#links.keys()].map((k) => this.#handOver(k)))
    await Promise.all(
      [...this.#docs.values()].map(async (doc) => {
        // A draft that could not be written is tried once more: there may be room by now.
        const draft = async () => {
          await doc.drafting
          if (!this.#only(doc)) return
          this.#keepDraft(doc)
          await doc.drafting
        }
        await Promise.all([this.#saveNow(doc), draft()])
      }),
    )
  }

  /** Whether closing the window now would lose something typed. `drafts`: what is stored goes as well. */
  loose(drafts = false): boolean {
    return [...this.#docs.values()].some((d) => (drafts ? unsaved(d) : this.#only(d)))
  }

  // ---- inside ------------------------------------------------------------------------------------------------------

  /** This window has the only copy of its text, for all it knows. */
  #only(doc: Doc): boolean {
    return unsaved(doc) && doc.stored?.text !== doc.text
  }

  #made(f: Pick<FileInfo, 'project' | 'path'>, base: Version): Doc {
    const doc: Doc = {
      ...fresh(base),
      project: f.project,
      path: f.path,
      at: ++this.#at,
      failed: null,
      said: null,
      asking: false,
      asked: false,
      by: null,
      timer: undefined,
      jobs: Promise.resolve(),
      waiting: 0,
      offered: null,
      stored: null,
      names: new Set(),
      pane: null,
      full: false,
      drafting: null,
      told: false,
      view: null,
    }
    this.#docs.set(keyOf(f), doc)
    return doc
  }

  /** What a window that is gone left for a file, under the name it has now or had then. */
  #claim(f: Where): Promise<Draft | null> {
    const at = this.#named(f)
    return this.#drafts.claim(at, (d) => {
      const now = d.file === undefined ? undefined : this.#where.get(d.file)
      return now !== undefined && now.generation === d.generation && now.path !== at.path
    })
  }

  /** The file under the name it has now. */
  #named(f: Where): Where {
    const now = f.id === undefined ? undefined : this.#where.get(f.id)
    return now && now.generation === f.generation ? { ...f, path: now.path } : f
  }

  #key(f: Where): string {
    return keyOf(this.#named(f))
  }

  /** The panes as they are now. One that shows the same file under another name takes along what is kept of it. */
  #follow(model: { files: Record<number, FileInfo> }): void {
    const files = Object.values(model.files)
    const moved = files.flatMap((f) => {
      const was = this.#where.get(f.id)
      return was && was.generation === f.generation && was.project === f.project && was.path !== f.path ? [{ from: keyOf(was), was: was.path, f }] : []
    })
    this.#where = new Map(files.map((f) => [f.id, { project: f.project, path: f.path, generation: f.generation }]))
    // All are taken out first: two may have changed names.
    const taken = moved.map(({ from, was, f }) => {
      const it = { was, f, doc: this.#docs.get(from), links: this.#links.get(from) }
      this.#early.get(from)?.end()
      this.#docs.delete(from)
      this.#links.delete(from)
      return it
    })
    for (const { f, doc } of taken) {
      const there = doc && this.#docs.get(keyOf(f))
      if (there) this.#aside(there)
    }
    // What a window that is gone left goes along too: the pane may be closed before anybody opens the file.
    const another = (d: Draft) => d.file !== undefined && this.#where.get(d.file)?.generation === d.generation
    for (const project of new Set(taken.map(({ f }) => f.project))) {
      const moves = taken.filter(({ f }) => f.project === project).map(({ was, f }) => ({ was, path: f.path, file: f.id, generation: f.generation }))
      void this.#drafts.follow(project, moves, another)
      notesFollow(project, moves)
    }
    for (const { f, doc, links } of taken) {
      const to = keyOf(f)
      this.#early.get(to)?.end()
      if (links) {
        for (const l of links) l.key = to
        this.#links.set(to, new Set([...(this.#links.get(to) ?? []), ...links]))
      }
      if (!doc) continue
      doc.path = f.path
      if (doc.names.size) doc.names.add(f.path)
      this.#docs.set(to, doc)
      this.#changed(doc)
    }
  }

  /** A text of a file that had the name before, and has no pane: the next window that opens the file offers it. */
  #aside(doc: Doc): void {
    clearTimeout(doc.timer)
    const { revision, is } = doc.base
    this.#docs.delete(keyOf(doc))
    if (!unsaved(doc)) return
    void this.#drafts.leave({ project: doc.project, path: doc.path, text: doc.text, revision, lineEnds: is.text?.lineEnds ?? 'lf', bom: is.text?.bom ?? false, time: Date.now() })
    void this.#drafts.remove(doc.project, doc.path)
  }

  /** Something of it has changed: the panes say so, and its draft follows. */
  #changed(doc?: Doc): void {
    if (doc) {
      doc.view = null
      this.#keepDraft(doc)
    } else for (const d of this.#docs.values()) d.view = null
    for (const l of this.#listeners) l()
  }

  /** One that no page shows, with nothing of the person's in it, is read anew when it is opened again. Not while something
   * is under way for it: that must not reach the pages of the one that takes its place. */
  #letGo(doc: Doc): void {
    if (unsaved(doc) || doc.waiting || doc.drafting || this.#links.has(keyOf(doc)) || this.#docs.get(keyOf(doc)) !== doc) return
    clearTimeout(doc.timer)
    this.#docs.delete(keyOf(doc))
  }

  #linksOf(doc: Doc): Link[] {
    return [...(this.#links.get(keyOf(doc)) ?? [])].filter((l) => !l.ended)
  }

  #shut(links: Iterable<Link> = []): void {
    for (const l of links) l.shut = Date.now()
  }

  /** The person just closed the pane this page was in. */
  #closed(link: Link | null): boolean {
    return link !== null && link.shut > 0 && Date.now() - link.shut < SHUT
  }

  /** Nothing of the person's is kept: they closed the pane without saving, or a page typed once they had closed it. The
   * file does not open again for it. */
  #forget(doc: Doc): void {
    clearTimeout(doc.timer)
    doc.failed = null
    doc.offered = null
    this.#replace(doc, () => giveUp(doc))
  }

  /** The pages show the text the document has now. */
  #push(doc: Doc, but?: Link): void {
    for (const l of this.#linksOf(doc)) if (l !== but) l.page.change(doc.text, doc.at)
  }

  /** What the person has becomes another text than their pages'. */
  #replace<T>(doc: Doc, by: () => T): T {
    const { text } = doc
    const what = by()
    if (!same(text, doc.text, doc.base.is)) {
      doc.at = ++this.#at
      doc.by = null
      this.#push(doc)
    }
    this.#changed(doc)
    return what
  }

  /** A text an earlier window left: the person says whether it goes to the disk. */
  #offer(doc: Doc, d: Draft, disk: Conflict['disk']): void {
    offered(doc, d, disk)
    doc.at = ++this.#at
    doc.offered = d
    doc.names.add(doc.path)
    doc.stored = { path: doc.path, text: d.text, revision: d.revision }
    this.#push(doc)
    this.#changed(doc)
  }

  #edited(doc: Doc, link: Link, text: string, at: number): void {
    // A page on its way out, and the one that took its place was typed in since: the later text stands.
    if (link.ended && doc.by !== null && doc.by.n > link.n) return
    if (this.#closed(link) && (link.ended || !this.#pane(doc))) return
    const crossed = at !== doc.at
    const first = !unsaved(doc)
    doc.by = link
    doc.said = null
    doc.asked = false
    typed(doc, text, crossed)
    if (crossed && doc.offered && doc.conflict) {
      // It was not typed in the text an earlier window left, which the next window offers again.
      void this.#drafts.leave(doc.offered)
      doc.conflict = { ...doc.conflict, draft: null }
    }
    doc.offered = null
    if (crossed) {
      doc.at = ++this.#at
      this.#push(doc)
    } else this.#push(doc, link)
    if (!unsaved(doc)) {
      clearTimeout(doc.timer)
      doc.failed = null
      return this.#changed(doc)
    }
    this.#changed(doc)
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
      let tried: Kept | null = null
      for (;;) {
        const { path, text, base } = doc
        /** Those under the names the file had go once one is there under its own, or none is needed. */
        const older = async () => {
          for (const was of doc.names) {
            if (was === path) continue
            doc.names.delete(was)
            // oxlint-disable-next-line no-await-in-loop -- the storage does one thing at a time
            if (!this.#docs.has(keyOf({ project: doc.project, path: was }))) await this.#drafts.remove(doc.project, was)
          }
        }
        if (!unsaved(doc)) {
          if (!doc.stored && !doc.full && !tried) break
          tried = doc.stored = null
          doc.full = false
          await this.#drafts.remove(doc.project, path)
          await older()
          continue
        }
        const { revision } = base
        const is = (k: Kept | null) => k?.path === path && k.text === text && k.revision === revision
        if (is(doc.stored) || is(tried)) break
        tried = { path, text, revision }
        doc.names.add(path)
        const of = base.is.text
        const f = this.#pane(doc)
        if (f) doc.pane = { file: f.id, generation: f.generation }
        const kept = await this.#drafts.put({ project: doc.project, path, ...doc.pane, text, revision, lineEnds: of?.lineEnds ?? 'lf', bom: of?.bom ?? false, time: Date.now() })
        if (kept) doc.stored = tried
        if (kept) await older()
        if (doc.full === !kept) continue
        doc.full = !kept
        this.#changed(doc)
      }
      doc.drafting = null
      this.#letGo(doc)
    })()
  }

  /** The disk has the person's text. */
  #settled(doc: Doc): void {
    doc.offered = null
    doc.failed = null
    doc.asking = false
    doc.told = false
    doc.said = 'saved'
    clearTimeout(doc.timer)
    this.#changed(doc)
  }

  /** Each page of a file hands over what is typed in it; which of them did in time. */
  async #handOver(key: string): Promise<Set<Link>> {
    const said = new Set<Link>()
    const pages = [...(this.#links.get(key) ?? [])].filter((l) => !l.ended)
    await within(Promise.all(pages.map(async (l) => (l.writes && (await l.page.flush()), said.add(l)))), HAND_OVER)
    return new Set(said)
  }

  #job(doc: Doc, job: () => Promise<void>): Promise<void> {
    doc.waiting++
    const p = doc.jobs.then(job).finally(() => {
      doc.waiting--
      this.#letGo(doc)
    })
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
    return Object.values(files).find((x) => keyOf(x) === keyOf(f)) ?? null
  }

  /** A pane that another window closed, or gave to the next file, while something typed in it is not saved: the file opens
   * again. Asked at each change of the model. */
  #panes(one?: Doc): void {
    const model = this.#session.getView().model
    if (!model || (!one && this.#model === model)) return
    if (this.#model !== model) this.#follow(model)
    this.#model = model
    // Opened again before the daemon heard of the close, which it refuses then.
    for (const [file, c] of this.#closing) {
      const f = model.files[file]
      if (f?.generation === c.generation && (f.opens ?? 0) !== c.opens) c.stays()
    }
    for (const doc of one ? [one] : this.#docs.values()) {
      if (!unsaved(doc) || this.#pane(doc)) continue
      if (this.#closed(doc.by)) this.#forget(doc)
      else if (doc.flying === null && this.#session.client) void this.#job(doc, async () => void (unsaved(doc) && (await this.#home(doc))))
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
      const opened = await this.#session.call('files.open', { project: doc.project, path: doc.path, keep: true, pane: true })
      if (opened.kind !== 'file') return null
      const { file } = opened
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
  async #settle(doc: Doc, other: string | null): Promise<Next> {
    const f = this.#pane(doc)
    if (!f) return 'wait'
    const { base } = doc
    const got = await this.#read(f, new AbortController().signal)
    if (this.#docs.get(keyOf(doc)) !== doc) return 'wait'
    // A page read it meanwhile, or the person chose.
    if (doc.base !== base) return this.#settle(doc, other)
    switch (got.kind) {
      case 'gone':
        // One the person never changed has nothing to keep: its pane says that it is gone.
        missing(doc, other)
        if (doc.conflict) doc.failed = null
        this.#changed(doc)
        return 'go'
      case 'text':
      case 'other':
        this.#found(doc, { revision: got.is.revision, text: got.kind === 'text' ? got.text : null, is: got.is }, other)
        return 'go'
      case 'restless':
      case 'failed':
        if (!unsaved(doc)) return 'stop'
        doc.failed = got.kind === 'failed' ? refusalWords(got.error) : 'Something writes to the file all the time.'
        this.#changed(doc)
        return 'stop'
      default:
        // Both are heard of, and asked again then.
        return 'wait'
    }
  }

  #found(doc: Doc, v: Version, other: string | null): void {
    const what = this.#replace(doc, () => found(doc, v, other))
    if (what === 'saved') this.#settled(doc)
    else if (what === 'changed') this.#say(doc)
    else if (what === 'ask') {
      doc.failed = null
      this.#changed(doc)
    }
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
      if (this.#docs.get(keyOf(doc)) !== doc || doc.conflict || !unsaved(doc) || !this.#session.client) return
      const pane = await this.#home(doc)
      // The text may have changed while the pane opened, and a choice may have been asked for.
      if (!pane || doc.conflict || !unsaved(doc)) return
      // What the last answer would have said, the file does.
      const next = doc.unsure ? await this.#settle(doc, null) : await this.#send(doc, pane, pause)
      if (next === 'stop') return
      if (next === 'wait') await pause(50)
      if (n >= TRIES && this.#session.client && !doc.conflict && unsaved(doc)) {
        doc.failed = 'agentloft did not take the text.'
        return this.#changed(doc)
      }
    }
  }

  /** Sends the text once. */
  async #send(doc: Doc, pane: { file: number; generation: number }, pause: (ms: number) => Promise<void>): Promise<Next> {
    const { text, base, anew } = doc
    doc.flying = text
    const goes = anew ? whole(text, base.is.text) : text
    // Of every other file the daemon keeps them.
    const ends = base.is.text && (anew || base.is.text.lineEnds === 'mixed') ? { text: { ...base.is.text, lineEnds: lineEnds(goes) } } : {}
    const r = await saveText(pane, anew ? null : base.revision, goes, { call: (m, p) => this.#session.call(m, p), ...(this.#d.fetch ? { fetch: this.#d.fetch } : {}) }, (save) => this.#mine.add(save))
    if (r.kind === 'saved') {
      this.#replace(doc, () => landed(doc, { revision: r.revision, text, is: { ...base.is, ...ends, revision: r.revision, size: r.size } }))
      doc.failed = null
      if (!unsaved(doc)) this.#settled(doc)
      else {
        // Typed on meanwhile.
        this.#changed(doc)
        this.#soon(doc)
      }
      return 'stop'
    }
    if (r.kind === 'lost') lost(doc, text)
    else refused(doc)
    this.#changed(doc)
    switch (r.kind) {
      case 'lost':
        return this.#settle(doc, null)
      case 'stale':
        return this.#settle(doc, r.other)
      case 'offline':
        return 'stop'
      case 'failed':
        doc.failed = r.why
        this.#changed(doc)
        return 'stop'
      case 'busy':
        await pause(Math.min(3000, r.retryMs))
        return 'go'
      case 'moved':
        // The model hears of it in a moment.
        return 'wait'
    }
  }
}

const keyOf = (f: Pick<FileInfo, 'project' | 'path'>) => `${f.project}\n${sameAs(f.path)}`

const all = new WeakMap<Session, Documents>()

/** The window's texts; `session` lives as long as the window's page, longer than any screen of it. */
export function documentsOf(session: Session): Documents {
  const had = all.get(session)
  if (had) return had
  const docs = new Documents(session)
  all.set(session, docs)
  held.closing = (pane) => docs.closing(pane)
  held.stays = (file) => docs.stays(file)
  held.settled = (project, path) => docs.settled(project, path)
  addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void docs.leaving())
  addEventListener('pagehide', () => void docs.leaving())
  // The app waits for the page before a window goes. Then, there as in a browser, the person is asked only when a close
  // would lose a text. An app too old to ask (it has no `onLeaving`) would only keep its window open without a word.
  appWindow?.onLeaving?.(async (drafts) => {
    await docs.leaving()
    return docs.loose(drafts)
  })
  if (!appWindow || appWindow.onLeaving) {
    addEventListener('beforeunload', (e) => {
      if (docs.loose()) e.preventDefault()
    })
  }
  return docs
}
