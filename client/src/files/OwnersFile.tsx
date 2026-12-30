// An open file for the owner: core's bar, and under it what shows the file, its opener's page or core's own text. The
// pane stays while its file changes (the preview), and each change has a generation: what was read for one never shows
// under another's name, and a page opened for one never gets the next.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp, useWin } from '../context.ts'
import { refusalWords } from '../main/actions.ts'
import { allowFolder } from '../main/folders.ts'
import type { Desk } from '../notes/desk.ts'
import { NotesBar, NotesTrouble, WithNotes } from '../notes/Notes.tsx'
import { useSending } from '../notes/sending.tsx'
import { count } from '../notes/store.ts'
import type { FileAnswer, PageFile, Passage } from '../plugins/pageFile.ts'
import { HostsContext, ViewPlace } from '../plugins/ViewHost.tsx'
import { focus } from '../terminal/focus.ts'
import { Notice } from '../ui/kit.tsx'
import { lazyDialog } from '../ui/lazyDialog.tsx'
import { toast } from '../ui/toast.tsx'
import { readFile, type FileAsk, type FileRead } from './bytes.ts'
import { nearFile } from './beside.ts'
import { Compare } from './Compare.tsx'
import { documentsOf, type Documents, type DocView, type Version } from './documents.ts'
import { FileBar } from './FileBar.tsx'
import { FileCard, FileTrouble } from './FileCard.tsx'
import type { PaneProps } from './FilePane.tsx'
import { contentDrawn, fileWithKeys, focusFile } from './keys.ts'
import { openerWords, ownOf, parts } from './names.ts'
import { download, openInSystem, saveCopy } from './system.ts'
import { CHANGED, CloseUnsaved, FileNotice, ReadOnly, stateWords } from './Unsaved.tsx'
import { PlainText } from './PlainText.tsx'
import { shownText, type ShownText } from './shownText.ts'
import { viewOfFile } from './views.ts'
import { deskOf } from './notes/desk.ts'
import { filePane, saysKept } from './notes/pane.ts'

const OpenWith = lazyDialog(() => import('./OpenWith.tsx').then((m) => m.default))

/** The file as it was last read for this generation of the pane; null until then. It is read again on a new connection and
 * when somebody else changed it, and what is on show stays meanwhile. */
function useRead(f: FileInfo, ask: FileAsk, docs: Documents): { read: FileRead | null; live: boolean; again(): void } {
  const { session } = useApp()
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  const [got, setGot] = useState<{ generation: number; read: FileRead } | null>(null)
  const [tries, setTries] = useState(0)
  const { id, generation } = f
  useEffect(() => {
    if (!live) return
    const ended = new AbortController()
    void readFile({ id, generation }, { call: (method, params) => session.call(method, params) }, ended.signal, ask).then((read) => {
      if (ended.signal.aborted || read.kind === 'stale') return
      setGot((was) => (was?.generation === generation && same(was.read, read) ? was : { generation, read }))
    })
    return () => ended.abort()
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `tries` counts the person's "again" and the disk's changes
  }, [session, live, id, generation, ask, tries])
  useEffect(() => {
    if (!live) return
    // A save of this window's leaves the file what it is: its text is known here.
    return live.on('files.changed', (e) => {
      if (e.file === id && e.generation === generation && (ask === 'text' || !docs.own(e.save))) setTries((n) => n + 1)
    })
  }, [live, id, generation, ask, docs])
  // The person's "again" shows that it is being read, so the answer is seen and said even when it is the same one.
  const again = () => {
    setGot(null)
    setTries((n) => n + 1)
  }
  return { read: got?.generation === generation ? got.read : null, live: live !== null, again }
}

const same = (a: FileRead, b: FileRead) => 'is' in a && 'is' in b && a.kind === b.kind && a.is.revision === b.is.revision

/** How often a view that went away is asked for again before core shows the file itself: a plugin that closes its view
 * each time would else go on for ever. */
const ASKS = 3

/** The view of the file's opener: `view` once it is there, `none` when core shows the file itself, for want of an
 * opener or because its plugin cannot (it is off, or no longer opens this). Asked again once the plugin changed. */
function useOpenersView(f: FileInfo): { view: ReturnType<typeof viewOfFile>; none: boolean } {
  const { session, model } = useApp()
  const { views } = useWin()
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  const view = viewOfFile(views, f)
  const { id, generation, opener, project } = f
  const plugin = opener.kind === 'plugin' ? opener.plugin : null
  const is = model.plugins?.find((p) => p.id === plugin)
  // What its answer depends on.
  const about = plugin === null ? null : [generation, plugin, is?.version, is?.state, is?.on.includes(project)].join(' ')
  const [refused, setRefused] = useState<string | null>(null)
  const asked = useRef<{ about: string; by: unknown; times: number } | null>(null)
  const there = view !== null
  useEffect(() => {
    if (!live || about === null || there || refused === about) return
    const was = asked.current
    const times = was?.about === about && was.by === live ? was.times + 1 : 1
    asked.current = { about, by: live, times }
    let ended = false
    const ask = times > ASKS ? Promise.reject(new Error('its view keeps closing')) : session.call('files.view', { file: id, generation })
    ask.catch((e: unknown) => {
      // The pane moved on, or the connection dropped: the next one asks.
      if (ended || e instanceof ConnectionClosed || (e instanceof ProtocolError && e.reason === 'changed')) return
      setRefused(about)
    })
    return () => void (ended = true)
  }, [session, live, about, there, refused, id, generation])
  return { view, none: about === null || (!there && refused === about) }
}

const failed = (reason: string, message: string): FileAnswer => ({ error: { code: 'failed', reason, message } })

/** What a page hears of a read that failed: a reason for programs, and words that name no file. */
function pageAnswer(read: FileRead): FileAnswer {
  switch (read.kind) {
    case 'text':
      return { text: read.text }
    case 'bytes':
      return { bytes: read.bytes, revision: read.is.revision }
    case 'other':
      return failed('notText', 'the file is not text')
    case 'gone':
      return failed('notFound', 'the file is gone')
    case 'restless':
      return failed('stale', 'the file changed each time it was read')
    case 'failed': {
      const e = read.error
      if (e instanceof ProtocolError && e.reason === 'tooBig') return failed('tooBig', 'the file is above 64 MB')
      return { error: { code: e instanceof ProtocolError ? e.code : 'failed', message: 'the file could not be read' } }
    }
    case 'facts':
    case 'stale':
      return { error: { code: 'unavailable', message: 'the window lost its connection, or shows another file' } }
  }
}

/** Gives the file's page what it may have: its name, line and bytes, and, for an opener that writes, the way to change it.
 * `kept`: the window has text of the person's for it, which its page shows whatever is on disk. Whether it is in its place
 * yet. */
function usePageFile(f: FileInfo, write: boolean | null, facts: FilesReadResult | null, kept: boolean, docs: Documents, onText: (is: FilesReadResult) => void, desk: Desk<Passage> | null): boolean {
  const { session } = useApp()
  const { actions, notices } = useWin()
  const hosts = useContext(HostsContext)
  const { id, generation, line, path, project } = f
  const near = useMemo(() => nearFile({ id, generation }, { session, actions, notices }), [id, generation, session, actions, notices])
  const known = (facts !== null || kept) && write !== null
  const now = !write || facts?.readOnly !== undefined
  // A page hears this once, as it is opened, so another answer opens it anew (ViewFrame.tsx). Not over text that is not
  // saved: the person goes on in the page they have, and a save that is refused says why.
  const [had, setHad] = useState<{ generation: number; readOnly: boolean } | null>(null)
  const old = had?.generation === generation ? had.readOnly : null
  if (known && (old === null || (!kept && old !== now))) setHad({ generation, readOnly: now })
  const readOnly = kept ? (old ?? now) : now
  const revision = facts?.revision
  const file = useMemo<PageFile | null>(
    () =>
      known
        ? {
            generation,
            name: parts(path).name,
            ...(line === undefined ? {} : { line }),
            readOnly,
            ...(revision === undefined ? {} : { revision }),
            read: async (form, signal) => {
              if (form === 'text') {
                const got = await docs.text({ id, generation, project, path }, !readOnly, signal, onText)
                return 'kind' in got ? pageAnswer(got) : got
              }
              return pageAnswer(await readFile({ id, generation }, { call: (method, params) => session.call(method, params) }, signal, form))
            },
            // This very generation: what a page types never lands in the pane's next file.
            open: (page) => docs.open({ id, generation, project, path }, !readOnly, page),
            near,
            ...(desk ? { notes: desk.open } : {}),
            drawn: () => contentDrawn(id),
          }
        : null,
    [known, session, docs, id, generation, project, path, line, readOnly, revision, onText, desk, near],
  )
  useEffect(() => {
    if (!file) return
    const was = hosts.file(id)
    // The keys go along to the page that takes this one's place.
    if (was?.generation === file.generation && was.readOnly !== file.readOnly && fileWithKeys() === id) focusFile(id)
    hosts.setFile(id, file)
  }, [hosts, id, file])
  // A pane drawn anew (its tab shown again) has its page still there: it need not wait for the facts.
  return known || hosts.file(id)?.generation === generation
}

export function OwnersFile(p: { f: FileInfo } & Omit<PaneProps, 'file'>): ReactNode {
  return p.f.asks === undefined ? <ShownFile {...p} /> : <AsksFolder key={p.f.generation} {...p} folder={p.f.asks} />
}

function ShownFile({ f, held = 'tab', titleId, extra, onClose }: { f: FileInfo } & Omit<PaneProps, 'file'>): ReactNode {
  const { model, session } = useApp()
  const { actions } = useWin()
  const docs = documentsOf(session)
  const doc = useSyncExternalStore(docs.subscribe, () => docs.view(f))
  const kept = doc !== null && (doc.unsaved || doc.conflict !== null)
  const { view, none } = useOpenersView(f)
  const { read, live, again } = useRead(f, none ? 'text' : 'facts', docs)
  const { name } = parts(f.path)
  const own = ownOf(f.path) !== null
  // Notes for an agent, only in an overlay (ADR 0061); what a plugin keeps itself goes to none (ADR 0070).
  const desk = held === 'over' && !own ? deskOf(f, model.files) : null
  const listId = useId()
  const box = useRef<HTMLDivElement>(null)
  const atId = useId()
  const shown = useMemo(() => (none && read?.kind === 'text' ? shownText(read.text) : null), [none, read])
  const is = read && 'is' in read ? read.is : null
  // The text its page was given last, for the bar to say when it is not all of it.
  const [paged, setPaged] = useState<{ generation: number; is: FilesReadResult } | null>(null)
  const { id, generation, project, path } = f
  const onText = useCallback((x: FilesReadResult) => setPaged({ generation, is: x }), [generation])
  const write = view?.file?.write ?? null
  const placed = usePageFile(f, write, is, kept, docs, onText, desk)
  // The page is not there yet, and will ask for the text: read meanwhile, it need not wait for both.
  const text = is?.text !== undefined
  useEffect(() => {
    if (live && write && text) docs.ahead({ id, generation, project, path })
  }, [live, write, text, docs, id, generation, project, path])
  // The opener by its name in the manifest, since a plugin may have several; the plugin's own when the view is not there.
  const by = (!none && view ? view.title : null) ?? openerWords(f, model.plugins)
  const lookAgain = () => {
    // The button goes with the notice; the pane keeps the keys.
    box.current?.focus({ preventScroll: true })
    again()
  }
  const projectName = model.projects.find((x) => x.id === f.project)?.name ?? 'this project'
  const allow = async (folder: string) => {
    try {
      if (!(await allowFolder(session, f.project, folder, true))) return
      docs.save(f)
      focusFile(f.id)
    } catch (e) {
      toast(refusalWords(e), { error: true })
    }
  }
  const close = () => {
    onClose?.()
    actions.closeFile(f.id)
  }
  const sending = useSending(desk, filePane(f, docs, (onShow) => (onShow ? close() : actions.closeFile(f.id))))
  const notes = desk && sending ? { desk, sending } : null
  /** Closed or moved by the person, with notes that are still to send. */
  const kindly = (how: 'closed' | 'tab') => notes && saysKept(count(notes.desk.notes()), f.path, how)
  const bring = own ? saveCopy : download
  const save = bring ? () => void bring(session, project, path) : undefined

  // An earlier window may have left a text for a file that is gone.
  const gone = read?.kind === 'gone' && write === true
  useEffect(() => {
    if (gone) void docs.gone({ id, generation, project, path })
  }, [docs, gone, id, generation, project, path])

  // Trouble goes before the page: there is nothing for it to show, unless it has what the person typed.
  const trouble = read !== null && is === null && !(kept && !none)
  const page = !none && !trouble && view && placed ? view.placement : null
  const content = trouble || (none && read !== null && read.kind !== 'facts') ? read : null
  const drawn = content === null ? null : generation
  useEffect(() => {
    if (drawn !== null) contentDrawn(id)
  }, [drawn, id])

  const words = stateWords(doc, live)
  const state = own && words === CHANGED ? 'Changed just now' : words
  const barIs = none ? is : paged?.generation === generation ? paged.is : null
  const compare = useCompare(f, doc, docs)
  const beside = (shows: ReactNode) =>
    notes ? (
      <WithNotes desk={notes.desk} listId={listId} toText={() => focusFile(id)} sending={notes.sending}>
        {shows}
      </WithNotes>
    ) : (
      shows
    )
  // The generation "Open with…" was asked for: a preview that goes on to another file takes the question away.
  const [asking, setAsking] = useState<number | null>(null)
  return (
    // Keys that come into the file, by any way, are no terminal's.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the save key, wherever in the file's pane the keys are
    <div
      className="file"
      data-file={f.id}
      onFocus={() => focus.off()}
      onKeyDown={(e) => {
        if (e.code !== 'KeyS' || e.ctrlKey === e.metaKey || e.altKey || e.shiftKey || !(write || kept)) return
        e.preventDefault()
        docs.save(f)
      }}
    >
      <FileBar f={f} state={state} aloud={state === 'Not saved' || words === CHANGED || (state === 'Saved' && doc?.asked === true)} is={barIs} cut={shown?.cut ?? null} by={by} cannot={none && by !== null} held={held} titleId={titleId} extra={extra} onDownload={trouble ? undefined : save} onOpenWith={() => setAsking(generation)} onClose={onClose} notes={notes ? (<><span className="sep" aria-hidden="true" /><NotesBar desk={notes.desk} listId={listId} sending={notes.sending} /></>) : null} onLeave={kindly} />
      {asking === generation ? (
        <Suspense fallback={null}>
          <OpenWith f={f} held={held} onClose={() => setAsking(null)} />
        </Suspense>
      ) : null}
      {write && is?.readOnly && !kept ? <ReadOnly is={is} own={own} /> : null}
      {doc && !compare.shown ? <FileNotice doc={doc} live={live} compare={compare.open} docs={docs} f={f} close={close} project={projectName} allow={(folder) => void allow(folder)} /> : null}
      {doc ? <CloseUnsaved doc={doc} f={f} docs={docs} close={close} /> : null}
      {notes ? <NotesTrouble desk={notes.desk} sending={notes.sending} /> : null}
      {beside(compare.shown ? (
        compare.shown
      ) : page !== null ? (
        // The page takes the keys itself; the pane only holds them until it is there.
        <div className="fbody" ref={box} tabIndex={-1}>
          <ViewPlace placement={page} />
        </div>
      ) : (
        // The keys scroll it, so it takes them.
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex, jsx-a11y/prefer-tag-over-role
        <div className="fbody" ref={box} role="group" tabIndex={0} aria-label={`${name}: content`} aria-describedby={shown && f.line ? atId : undefined} aria-busy={drawn === null}>
          {content === null ? (
            <output className="vload">{live ? 'Opening the file…' : 'Connecting to agentloft…'}</output>
          ) : (
            <Content f={f} read={content} shown={shown} atId={atId} cannot={by} save={save} again={lookAgain} close={close} />
          )}
        </div>
      ))}
    </div>
  )
}

/** A file outside the project, in a folder the person was not asked about yet (ADR 0060): core asks, in the file's place,
 * and nothing of the file is read before the yes. */
function AsksFolder({ f, folder, held = 'tab', titleId, extra, onClose }: { f: FileInfo; folder: string } & Omit<PaneProps, 'file'>): ReactNode {
  const { model, session } = useApp()
  const { actions, tabs } = useWin()
  const docs = documentsOf(session)
  const doc = useSyncExternalStore(docs.subscribe, () => docs.view(f))
  const [busy, setBusy] = useState(false)
  const { name } = parts(f.path)
  const { id } = f
  /** Not the person's own act: `aloft` typed at their shell's prompt is theirs. */
  const byAgent = f.openedBy !== undefined && f.typedIn === undefined
  useEffect(() => contentDrawn(id), [id])
  const close = () => {
    onClose?.()
    actions.closeFile(id)
  }
  const show = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (!(await allowFolder(session, f.project, folder, false))) return
      toast(`Showing files from ${folder}`)
      focusFile(id)
      // The daemon gave the pane a view of its opener by now. What the person's rules open in a program of its own goes
      // there, as it would have at once: the person's command also for an agent, the system's app never (ADR 0055). The
      // yes was to showing a folder, and the file is of the agent's choosing: it stays in its pane.
      const now = session.getView().model?.files[id]
      if (!now || now.path !== f.path || now.asks !== undefined) return
      const at = { file: id, generation: now.generation }
      const by = (await session.call('files.openers', at)).now
      if (by.kind === 'command') await actions.openFileWith(at, { opener: by, place: held === 'over' ? 'overlay' : 'tab', always: false })
      else if (by.kind === 'system' && openInSystem && !byAgent) {
        await openInSystem(f.project, f.path)
        close()
      }
    } catch (e) {
      toast(refusalWords(e), { error: true })
    } finally {
      setBusy(false)
    }
  }
  const where = model.projects.find((x) => x.id === f.project)?.name ?? 'this project'
  const by = byAgent ? tabs.get(f.openedBy!) : undefined
  return (
    // Keys that come into the file, by any way, are no terminal's.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the keys only pass here
    <div className="file" data-file={id} onFocus={() => focus.off()}>
      <FileBar f={f} state={stateWords(doc, true)} aloud={false} is={null} cut={null} by={null} cannot={false} held={held} titleId={titleId} extra={extra} onClose={onClose} />
      {doc ? <CloseUnsaved doc={doc} f={f} docs={docs} close={close} /> : null}
      <div className="fbody" tabIndex={-1}>
        <div className="fsay">
          <Notice
            icon="folder"
            title={`Show files from ${folder} in ${where}?`}
            actions={[
              { label: 'Show this folder', primary: true, onClick: () => void show() },
              { label: 'Close it', ghost: true, onClick: close },
            ]}
          >
            {by ? `${by.title} wants to show you ${name} from there. ` : `${name} is there. `}
            {where} can then show any file in that folder, until you take it back. Changing one asks you again.
          </Notice>
        </div>
      </div>
    </div>
  )
}

/** The two texts side by side, once the person asked for them and as long as there is something to choose. */
function useCompare(f: FileInfo, doc: DocView | null, docs: Documents): { shown: ReactNode; open: () => void } {
  const [on, setOn] = useState<string | null>(null)
  const about = f.path
  const disk = doc?.conflict ? doc.conflict.disk : doc?.failed ? doc.base : 'gone'
  const show = on === about && doc !== null && disk !== 'gone' && disk.text !== null
  // Decided, or gone on by itself: the next conflict begins with its notice.
  if (on !== null && !show) setOn(null)
  const end = (then?: () => unknown) => () => {
    setOn(null)
    then?.()
    focusFile(f.id)
  }
  const keep = (shown: Version) => {
    if (doc?.conflict) void docs.keepMine(f, shown).then((saved) => saved && toast('Saved'))
    else docs.save(f)
  }
  return {
    open: () => setOn(about),
    shown: show ? <Compare file={f.id} mine={doc.text} disk={disk} keep={(v) => end(() => keep(v))()} take={doc.conflict ? end(() => docs.take(f)) : null} close={end()} /> : null,
  }
}

/** The file as core shows it: its text or its card, or why there is nothing to show. */
function Content({ f, read, shown, atId, cannot, save, again, close }: { f: FileInfo; read: FileRead; shown: ShownText | null; atId: string; cannot: string | null; save: (() => void) | undefined; again: () => void; close: () => void }): ReactNode {
  const { name } = parts(f.path)
  const closing = { label: 'Close it', ghost: true, onClick: close }
  switch (read.kind) {
    case 'text':
      return shown && <PlainText key={f.generation} shown={shown} line={f.line ?? null} atId={atId} />
    case 'other':
      return <FileCard project={f.project} path={f.path} size={read.is.size} cannot={cannot} onDownload={save} />
    case 'gone':
      return (
        <FileTrouble title="This file is gone" actions={[{ label: 'Look again', primary: true, onClick: again }, closing]}>
          {f.path} was deleted, moved or renamed.
        </FileTrouble>
      )
    case 'restless':
      return (
        <FileTrouble title="This file keeps changing" actions={[{ label: 'Try again', primary: true, onClick: again }, closing]}>
          Something wrote to {name} each time it was read.
        </FileTrouble>
      )
    case 'failed':
      return (
        <FileTrouble title={`${name} can’t be shown`} actions={[{ label: 'Try again', primary: true, onClick: again }, closing]}>
          {refusalWords(read.error)}
        </FileTrouble>
      )
    case 'bytes':
    case 'facts':
    case 'stale':
      return null
  }
}
