// One plugin view's frame: the sandboxed iframe with its page, and what core says over it (starting, restarting,
// stopped, the page left, the page asks for a click). The page talks only on its port (`channel.ts`); everything it
// asks the daemon for goes through `Attached`, the view's instance on the daemon.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import type { Top } from '../files/dropped.ts'
import { REVEAL, reveal } from '../files/system.ts'
import { Icon, Notice } from '../ui/kit.tsx'
import { DropCover, Places } from './DropCover.tsx'
import { grabberGone, hasKeys, onFrameGrab, saysHere } from './frameFocus.ts'
import { openChannel, type EffectAct, type Channel, type HostSize, type Init, type PageError, type PageTheme, type ToPage, type UploadAsk } from './channel.ts'
import type { PageKeys } from './frameKeys.ts'
import { ACTIVE_MS, acts } from './gesture.ts'
import { inFile, type NotesPage, type PageEdits, type PageFile, type PageNear, type PageNotes, type Passage, type TakesNotes, type TextPassage } from './pageFile.ts'

/** A view's instance on the daemon, from `view.attach`: its page's address and nonce, and the calls it makes. */
export interface Attached {
  url: string
  nonce: string
  from: unknown
  params?: unknown
  /** The daemon says that this very page may know which tab the window shows (ADR 0073). */
  shownTab?: boolean
  /** The page's message for its backend, with the client's own gesture reading; `req`: the page waits for the answer,
   * which comes back as a `msg` with `re`. */
  /** `req` for a request, `post` for a post that wants its done; neither for one that does not. `act`: the person's act it
   * belongs to (`Acts`). */
  post(data: unknown, gesture: boolean, id?: { req: number } | { post: number }, act?: number): void
  dirty(dirty: boolean): void
  /** The daemon's verdict on an effect (a guest's, or one over the cap, is refused); resolves when allowed. `gesture`:
   * the client's own reading of the person's click; `press`: the person's act it belongs to, as in `post`. */
  act(act: EffectAct, gesture: boolean, press?: number): Promise<void>
  shown(shown: boolean): void
  /** The page went to another address. */
  left(): void
  detach(): void
}

/** What a host can do with its frame's page. */
export interface FrameHandle {
  send(m: ToPage): void
  /** Esc from core's own chrome: true when the page used it; no answer in time counts as not. */
  escape(): Promise<boolean>
}

export type BackendState = 'up' | 'restarting' | 'stopped'
export type ViewState = 'loading' | 'ready' | 'restarting' | 'stopped' | 'left' | 'paused'

/** How long core waits for a page to answer Esc before it closes the overlay. */
export const ESC_WAIT_MS = 200

/** The most reads of its file one page may have under way: each may hold the whole file. */
export const MAX_READS = 4
/** The most a page may ask of what lies near its file, waiting ones included: they wait for each other in the window. */
export const MAX_NEAR = 1000
/** The most pictures of one page that are being saved at once, or wait for the person's yes: the window holds each whole. */
export const MAX_SAVES = 4
/** The most uploads of one page at once. */
export const MAX_UPLOADS = 4
/** How long what a page typed or keeps may be on its way after the page is gone. */
const LINGER_MS = 500

export interface ViewFrameProps {
  pluginName: string
  title: string
  backend: BackendState
  host: HostSize
  theme: PageTheme
  /** The app's keys and the ones the plugin declared, for the page to forward what it does not use. */
  keys: PageKeys
  blob: string
  /** The file it shows, in a file's pane. */
  file?: PageFile
  /** Takes the person's notes on what the page shows, for a view that has them. */
  notes?: TakesNotes
  attach: () => Promise<Attached>
  /** The page did not use Esc: an overlay closes. */
  onEscape?: () => void
  /** An app chord the page forwarded; only while its frame has the focus. */
  onChord?: (chord: Shortcut) => void
  onDirty?: (dirty: boolean) => void
  /** The page's content height (a host that sizes to it listens). */
  onHeight?: (px: number) => void
  /** Start the plugin again, and its log (the stopped strip's buttons). */
  onStart?: () => void
  onLog?: () => void
  /** A guest's view: no effects at all. */
  guest?: boolean
  /** The page asks to send a text to an agent: the window shows its popover, and the page hears how it ended (null:
   * sent). The page's `to` only preselects an agent there. */
  /** `signal` aborts when the page gives up on the ask: the window takes it back. */
  onSendToAgent?: (ask: { text?: string; to?: number }, signal: AbortSignal) => Promise<{ code: string; reason?: string } | null>
  /** Uploads what the person chose in the page; absent where files are not uploaded. `gesture`: by the person's own act there,
   * as this window reads it. */
  onUpload?: (ask: UploadAsk, gesture: boolean, signal: AbortSignal, heard: (sent: number, total: number) => void) => Promise<{ paths: (string | null)[] } | { error: PageError }>
  /** The person dropped files on the page, at this folder: where they are at the end. Absent where nobody may. */
  onDrop?: (folder: string, tops: Top[], signal: AbortSignal) => Promise<(string | null)[]>
  /** The person chose files to upload, or let them go on the page, and nothing comes of it before `onUpload` or `onDrop` is
   * asked: they are told why. */
  onNoUpload?: (why: string) => void
  handle?: (h: FrameHandle | null) => void
  /** The terminal whose tab the window shows, for a page that may know it; absent for any other. */
  shownTab?: number | null
  /** Nothing its plugin may do with a click asks the browser for it. */
  clickEnds?: boolean
  /** The client's reading of the person's activation (tests replace it). */
  activation?: Pick<Navigator, 'userActivation'>
  escWait?: number
}

/** How long a page may take to say it is ready before the window says that it did not load. */
export const LOAD_MS = 10_000

/** The page's address: the daemon's, with this window's fragment (`#al=<nonce>.<theme>.<scheme>`) in place of any it
 * came with. The page reads the fragment whole, and this window's look is the one it is drawn in. */
export function pageSrc(url: string, nonce: string, theme: { name: string; scheme: string }): string {
  const at = url.indexOf('#')
  return `${at < 0 ? url : url.slice(0, at)}#al=${nonce}.${theme.name}.${theme.scheme}`
}

type Taker = NonNullable<PageFile['notes']> | TakesNotes
/** Who takes the notes on what the page shows: its file's pane, or its own. */
const takerOf = (p: Pick<ViewFrameProps, 'file' | 'notes'>): Taker | undefined => (p.file ? p.file.notes : p.notes)

/** What an earlier page of the file's pane left for this one. */
function kept(file: PageFile): Pick<NonNullable<Init['file']>, 'kept'> {
  const value = file.near?.kept()
  return value === undefined ? {} : { kept: value }
}

export function ViewFrame(p: ViewFrameProps): ReactNode {
  // A Reload is a new instance of the page: a new attach, a new frame. So is a file that can be changed now, or no more:
  // its page heard which as it was opened.
  const [round, setRound] = useState(0)
  return <Instance key={`${round} ${p.file?.readOnly ?? ''}`} {...p} reload={() => setRound((n) => n + 1)} />
}

function Instance(p: ViewFrameProps & { reload: () => void }): ReactNode {
  const frame = useRef<HTMLIFrameElement>(null)
  const [attached, setAttached] = useState<Attached | null>(null)
  // The page's address, fixed when it is attached: a new address would be a new page, which the frame takes for the
  // view leaving. A later look goes to the page over the channel.
  const [src, setSrc] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [left, setLeft] = useState(false)
  // The page has had its address for a while and said nothing: it did not load, or it failed as it started.
  const [silent, setSilent] = useState(false)
  // The page took the keyboard without the person's click, and the window took it back. Once may be a page focusing
  // its own field as it loads; twice, it is unloaded until the person shows it again.
  const [paused, setPaused] = useState(false)
  // Its pane is closing: nobody types in what is about to go.
  const [held, setHeld] = useState(false)
  useEffect(() => {
    let grabs = 0
    return onFrameGrab((f) => {
      if (f === frame.current && ++grabs >= 2) setPaused(true)
    })
  }, [])
  useLayoutEffect(() => {
    if (paused) grabberGone()
  }, [paused])
  // Why the daemon would not attach the view: shown with a way to try again.
  const [failed, setFailed] = useState<string | null>(null)
  // The latest props for the channel's callbacks, which live as long as the instance.
  const props = useRef(p)
  useEffect(() => {
    props.current = p
  })

  // Attach once; detach when the frame goes.
  useEffect(() => {
    let gone = false
    let mine: Attached | null = null
    props.current.attach().then(
      (a) => {
        if (gone) return a.detach()
        mine = a
        setSrc(pageSrc(a.url, a.nonce, props.current.theme))
        setAttached(a)
      },
      (e: unknown) => {
        if (!gone) setFailed(e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      gone = true
      mine?.detach()
    }
  }, [])

  // The channel: from the frame's first load to its second.
  const channel = useRef<Channel | null>(null)
  /** The line of its file the page knows. */
  const toldLine = useRef<number | undefined>(undefined)
  /** The revision of the bytes the page was given last: null before it asked for any, '' while it has none. */
  const bytesOf = useRef<string | null>(null)
  /** Gives the page's notes to who takes them now, nobody included; null while no page is there. */
  const follow = useRef<((now: Taker | undefined) => void) | null>(null)
  /** Files are held over the page: the window takes them (DropCover.tsx). */
  const [covered, setCovered] = useState(false)
  const places = useRef(new Places())
  const escWaiters = useRef<((handled: boolean) => void)[]>([])
  useEffect(() => {
    const el = frame.current
    if (!attached || !el) return
    // One chord each time the focus enters the frame: it counts again only once the focus went elsewhere in this
    // window (a forwarded chord mostly moves it there itself).
    let spent = false
    /** Since when the page has the keys, as far as this window has seen; null while it has not. */
    let keys: number | null = null
    const onFocusIn = (e: FocusEvent) => {
      if (e.target !== el) spent = false
      keys = e.target === el ? Date.now() : null
    }
    document.addEventListener('focusin', onFocusIn, true)
    /** Whether an act that activates the window now was surely made in the page: the click or key that opened the file, or
     * that gave the page the keys, activates it too, for a while. */
    const keysHeldLong = () => {
      if (document.activeElement !== el) keys = null
      else keys ??= Date.now()
      return keys !== null && Date.now() - keys > ACTIVE_MS
    }
    /** The page's asks to send to an agent still open, by its act's id: a page that gives up on one takes it back. */
    const asks = new Map<number, AbortController>()
    const uploads = new Map<number, AbortController>()
    /** The page's reads of its file under way, by their ids. */
    const reads = new Map<number, AbortController>()
    /** The file it was opened with: its place may have another by the time the last of it comes. */
    const own = props.current.file
    /** What the page asks of what lies near its file, by the asks' ids. */
    const near = new Map<number, AbortController>()
    /** Those among them that may ask the person: its links, and its pictures with no act. The page takes none back: its question
     * would go, and another stand there as the person presses its yes. */
    const questions = new Set<number>()
    let saves = 0
    /** Has it done, and answers with what came of it, unless the page gave up on it or is gone. */
    const beside = <T,>(id: number, job: (n: PageNear, signal: AbortSignal) => Promise<T>, answer: (how: T | { error: PageError }) => void, mayAsk = false) => {
      const n = props.current.file?.near
      if (!n) return answer({ error: { code: 'unavailable', message: 'this view has no file' } })
      if (near.size >= MAX_NEAR || near.has(id)) return answer({ error: { code: 'limited', reason: 'busy', message: `at most ${MAX_NEAR} at once` } })
      const ac = new AbortController()
      near.set(id, ac)
      if (mayAsk) questions.add(id)
      void job(n, ac.signal)
        .catch((): { error: PageError } => ({ error: { code: 'failed', message: 'it did not work' } }))
        .then((how) => {
          near.delete(id)
          questions.delete(id)
          if (!ac.signal.aborted) answer(how)
        })
    }
    /** The page's way to change its file, from its first state to its end: always the file it was opened for. */
    let edits: PageEdits | null = null
    let notes: PageNotes<Passage | TextPassage> | null = null
    /** The page takes notes, as it said last. */
    let noting = false
    /** A page speaks of its file's lines or of its own text, as this window opened it: of nothing else. */
    const fits = (at: Passage | TextPassage) => inFile(at) === (props.current.file !== undefined)
    let gone = false
    const flushes = new Map<number, () => void>()
    let flushId = 1
    const ch = openChannel({
      frame: el,
      nonce: attached.nonce,
      ...(props.current.activation ? { activation: props.current.activation } : {}),
      clickEnds: () => props.current.clickEnds === true,
      init: () => {
        const q = props.current
        toldLine.current = q.file?.line
        const { kind, ...place } = q.host
        return {
          host: kind,
          ...place,
          from: attached.from,
          ...(attached.params === undefined ? {} : { params: attached.params }),
          theme: q.theme,
          keys: q.keys,
          backend: q.backend === 'up' ? 'up' : 'down',
          blob: q.blob,
          ...(reveal ? { reveal: REVEAL } : {}),
          ...(q.onUpload && !q.guest ? { upload: true as const } : {}),
          ...(q.onDrop && !q.guest ? { drop: true as const } : {}),
          ...(q.file ? { file: { name: q.file.name, ...(q.file.line === undefined ? {} : { line: q.file.line }), readOnly: q.file.readOnly, ...kept(q.file) } } : {}),
        }
      },
      onMessage: (m, gesture, act) => {
        const q = props.current
        // From a page that is gone only what the person typed in it, and what it leaves for the next one.
        if (gone && m.t !== 'edited' && m.t !== 'save' && m.t !== 'keep') return
        switch (m.t) {
          case 'msg':
            attached.post(m.data, gesture, m.req !== undefined ? { req: m.req } : m.post !== undefined ? { post: m.post } : undefined, act)
            return
          case 'here':
            saysHere(el, m.here)
            return
          case 'drag':
            if (q.onDrop && !q.guest) setCovered(true)
            return
          case 'place':
            places.current.answer(m.n, m.folder)
            return
          case 'dirty':
            attached.dirty(m.dirty)
            q.onDirty?.(m.dirty)
            return
          case 'height':
            q.onHeight?.(m.px)
            return
          case 'esc': {
            const waiters = escWaiters.current.splice(0)
            if (waiters.length) for (const w of waiters) w(m.handled)
            else if (!m.handled) q.onEscape?.()
            return
          }
          case 'key':
            // A chord counts only from the frame that has the focus, right after the person's own key press there (it
            // activates this window too): a page in the background, or one sending on a timer, cannot press keys.
            if (!gesture || !hasKeys(el) || spent) return
            spent = true
            q.onChord?.(m.chord)
            return
          case 'refused':
            // Only of their own act: a page alone does not fill the window with words.
            if (m.upload && gesture && q.onUpload && !q.guest) q.onNoUpload?.(m.error.message ?? '')
            ch.send({ t: 'done', id: m.id, error: m.error })
            return
          case 'cancel':
            // Past its deadline the page has said the act failed: the window must not still do it. So what is still
            // open for the page is taken back, but what is in `questions`. A link or a copy asked by `act` is done
            // once the daemon answers it; a notice that asks the person about one is the daemon's effect, which the
            // page's act does not wait for, and no page's deadline closes it.
            asks.get(m.id)?.abort()
            asks.delete(m.id)
            uploads.get(m.id)?.abort()
            // A read given up keeps its place until it has ended: the daemon still reads the file for it.
            reads.get(m.id)?.abort()
            if (!questions.has(m.id)) near.get(m.id)?.abort()
            return
          case 'picture':
            beside(m.id, (n, signal) => n.picture(m.path, signal), (how) => {
              if ('error' in how) ch.send({ t: 'read', id: m.id, error: how.error })
              else ch.send({ t: 'read', id: m.id, ...how }, [how.bytes])
            })
            return
          case 'hasFiles':
            beside(m.id, (n, signal) => n.hasFiles(m.paths, signal), (how) => ch.send({ t: 'read', id: m.id, ...how }))
            return
          case 'follow': {
            const { t: _, id, ...link } = m
            beside(id, async (n, signal) => ({ error: await n.follow(link, gesture, signal) }), ({ error }) => ch.send({ t: 'done', id, ...(error ? { error } : {}) }), true)
            return
          }
          case 'addPicture':
            if (q.file?.readOnly) return ch.send({ t: 'done', id: m.id, error: { code: 'refused', reason: 'readOnly', message: 'this file cannot be changed here' } })
            if (saves >= MAX_SAVES) return ch.send({ t: 'done', id: m.id, error: { code: 'limited', reason: 'busy', message: `at most ${MAX_SAVES} pictures at once` } })
            beside(m.id, (n, signal) => (saves++, n.addPicture(m.name, m.bytes, gesture, signal).finally(() => saves--)), (how) => ch.send({ t: 'done', id: m.id, ...how }), !gesture)
            return
          case 'keep':
            ;(gone ? own : q.file)?.near?.keep(m.value)
            return
          case 'edited':
            edits?.edited(m.text, m.at)
            return
          case 'save': {
            const heldLong = keysHeldLong()
            // Asked by the person only if they just acted. Accepting a draft takes an act made in the page itself.
            const asked = m.asked && gesture
            edits?.save(asked, asked && heldLong)
            return
          }
          case 'flushed':
            flushes.get(m.id)?.()
            flushes.delete(m.id)
            return
          case 'takesNotes':
            noting = m.on
            notes?.takes(m.on)
            return
          case 'selected':
            if (m.passage === null || fits(m.passage)) notes?.selected(m.passage, m.at)
            return
          case 'moved':
            if (m.notes.every((n) => 'gone' in n || fits(n))) notes?.moved(m.notes)
            return
          case 'pressed':
            notes?.pressed(m.id)
            return
          case 'read': {
            const refuse = (error: { code: string; reason?: string; message: string }) => ch.send({ t: 'read', id: m.id, error })
            if (!q.file) return refuse({ code: 'unavailable', message: 'this view has no file' })
            if (reads.size >= MAX_READS || reads.has(m.id)) return refuse({ code: 'limited', reason: 'busy', message: `at most ${MAX_READS} reads at once` })
            const ac = new AbortController()
            reads.set(m.id, ac)
            if (m.form === 'bytes') bytesOf.current ??= ''
            void q.file.read(m.form, ac.signal).then((a) => {
              reads.delete(m.id)
              if (ac.signal.aborted) return
              if ('bytes' in a) {
                bytesOf.current = a.revision
                return ch.send({ t: 'read', id: m.id, bytes: a.bytes }, [a.bytes])
              }
              ch.send({ t: 'read', id: m.id, ...a })
            })
            return
          }
          case 'upload': {
            const refuse = (error: PageError) => ch.send({ t: 'done', id: m.id, error })
            if (q.guest) return refuse({ code: 'refused', reason: 'notAllowed' })
            if (!q.onUpload) return refuse({ code: 'unavailable', message: 'nothing is uploaded in this window: the files are on this computer already' })
            if (uploads.size >= MAX_UPLOADS || uploads.has(m.id)) {
              const message = `Nothing was uploaded: ${MAX_UPLOADS} uploads are under way already. Try again when one is done.`
              if (gesture) q.onNoUpload?.(message)
              return refuse({ code: 'limited', reason: 'busy', message })
            }
            const ac = new AbortController()
            uploads.set(m.id, ac)
            // Not ended with this page: the person sees it, and can cancel it, wherever they are in the window. The daemon ends
            // it when the view is closed.
            void q.onUpload({ folder: m.folder, files: m.files }, gesture, ac.signal, (sent, total) => ch.send({ t: 'progress', id: m.id, sent, total })).then((how) => {
              uploads.delete(m.id)
              ch.send({ t: 'done', id: m.id, ...how })
            })
            return
          }
          case 'act': {
            const answer = (error: { code: string; reason?: string } | null) => ch.send(error ? { t: 'done', id: m.id, error } : { t: 'done', id: m.id })
            if (q.guest) return answer({ code: 'refused', reason: 'notAllowed' })
            if (m.act.kind === 'sendToAgent') {
              // Not an effect the daemon rules on: core's popover asks the person, who picks the agent and sends.
              const { kind: _, ...ask } = m.act
              if (!q.onSendToAgent) return answer({ code: 'unavailable', reason: 'notBuilt' })
              const ac = new AbortController()
              asks.set(m.id, ac)
              const end = () => void (asks.get(m.id) === ac && asks.delete(m.id))
              q.onSendToAgent(ask, ac.signal).then(
                (e) => (end(), answer(e)),
                () => (end(), answer({ code: 'cancelled' })),
              )
              return
            }
            // The daemon does it: it sends the effect back to this window as client.effect, with its verdict on the
            // click, and the window acts or asks there. The page hears the daemon's answer.
            attached.act(m.act, gesture, act).then(
              () => answer(null),
              (e: { code?: string; reason?: string }) => {
                // Nothing comes of the act: it is not kept from what the page asks next.
                if (gesture) acts.came()
                answer({ code: e.code ?? 'refused', ...(e.reason ? { reason: e.reason } : {}) })
              },
            )
            return
          }
        }
      },
      onLeft: () => {
        edits?.end()
        edits = null
        follow.current = null
        notes?.end()
        notes = null
        for (const ac of near.values()) ac.abort()
        attached.left()
        setLeft(true)
      },
      onReady: () => {
        edits =
          props.current.file?.open?.({
            change: (text, at) => ch.send({ t: 'change', text, at }),
            flush: () =>
              new Promise((done) => {
                if (gone || !ch.ready) return done()
                flushes.set(++flushId, done)
                ch.send({ t: 'flush', id: flushId })
              }),
            hold: (on) => {
              if (gone) return
              // At once, not with the next drawing: a key pressed meanwhile would be typed.
              el.inert = on
              setHeld(on)
              if (!on || document.activeElement !== el) return
              el.blur()
              window.focus()
            },
          }) ?? null
        const page: NotesPage<Passage | TextPassage> = {
          show: (list) => ch.send({ t: 'notes', notes: list }),
          reveal: (id) => ch.send({ t: 'toNote', id }),
        }
        let taker: Taker | undefined
        follow.current = (now) => {
          if (now === taker) return
          notes?.end()
          taker = now
          notes = (now?.(page as NotesPage & NotesPage<TextPassage>) ?? null) as typeof notes
          if (!noting) return
          if (notes) notes.takes(true)
          else page.show(null)
        }
        follow.current(takerOf(props.current))
        // Nothing done before the page was there was done in it.
        keys = null
        keysHeldLong()
        setReady(true)
      },
    })
    channel.current = ch
    return () => {
      document.removeEventListener('focusin', onFocusIn, true)
      for (const ac of [...reads.values(), ...near.values()]) ac.abort()
      gone = true
      follow.current = null
      ch.close(own ? LINGER_MS : 0)
      edits?.end()
      notes?.end()
      for (const done of flushes.values()) done()
      channel.current = null
    }
  }, [attached])

  // What the host can do with the page.
  useEffect(() => {
    const handle: FrameHandle = {
      send: (m) => channel.current?.send(m),
      escape: () =>
        new Promise((res) => {
          if (!channel.current?.ready) return res(false)
          let done = false
          const finish = (handled: boolean) => {
            if (done) return
            done = true
            res(handled)
          }
          escWaiters.current.push(finish)
          channel.current.send({ t: 'esc' })
          setTimeout(() => {
            escWaiters.current = escWaiters.current.filter((w) => w !== finish)
            finish(false)
          }, props.current.escWait ?? ESC_WAIT_MS)
        }),
    }
    props.current.handle?.(handle)
    return () => props.current.handle?.(null)
  }, [])

  useEffect(() => {
    if (src === null || ready) return
    const t = setTimeout(() => setSilent(true), LOAD_MS)
    return () => clearTimeout(t)
  }, [src, ready])

  // Changes reach a ready page on its port.
  const { kind, side, width, height } = p.host
  useEffect(() => {
    if (ready) channel.current?.send({ t: 'host', kind, ...(side ? { side } : {}), width, height })
  }, [ready, kind, side, width, height])
  const theme = p.theme
  useEffect(() => {
    if (ready) channel.current?.send({ t: 'theme', ...theme })
  }, [ready, theme])
  // The person may change their keys, or move the file to an overlay, while its page is there.
  const keys = JSON.stringify(p.keys)
  useEffect(() => {
    if (ready) channel.current?.send({ t: 'keys', ...(JSON.parse(keys) as PageKeys) })
  }, [ready, keys])
  const down = p.backend !== 'up'
  useEffect(() => {
    if (ready) channel.current?.send({ t: 'state', backend: down ? 'down' : 'up' })
  }, [ready, down])

  // Both the page's own right and what its plugin has by now: around an update they may be of two versions.
  const shownTab = attached?.shownTab ? p.shownTab : undefined
  useEffect(() => {
    if (ready && shownTab !== undefined) channel.current?.send({ t: 'shownTab', terminal: shownTab })
  }, [ready, shownTab])

  const line = p.file?.line
  useEffect(() => {
    if (!ready || line === undefined || line === toldLine.current) return
    toldLine.current = line
    channel.current?.send({ t: 'file', line })
  }, [ready, line])
  // A file moved into an overlay takes notes, and one moved out of it none: the pane may say so only once its page is there.
  const taker = takerOf(p)
  useEffect(() => {
    if (ready) follow.current?.(taker)
  }, [ready, taker])
  // Only its pane hears of the disk: a page that shows the file's bytes reads them again.
  const revision = p.file?.revision
  useEffect(() => {
    if (ready && revision !== undefined && bytesOf.current !== null && bytesOf.current !== revision) channel.current?.send({ t: 'bytes' })
  }, [ready, revision])
  // Drawn: the frame is in sight once the page has its first state.
  useEffect(() => {
    if (ready) props.current.file?.drawn()
  }, [ready])

  // What was dropped goes on for as long as the page is there: its plugin's right to write is what lets it.
  const drops = useRef(new AbortController())
  useEffect(() => {
    const ac = (drops.current = new AbortController())
    return () => ac.abort()
  }, [])
  const dropped = (folder: string, tops: Top[]) => {
    const page = channel.current
    void p.onDrop!(folder, tops, drops.current.signal).then((all) => {
      const paths = all.filter((path) => path !== null)
      if (paths.length > 0) page?.send({ t: 'dropped', paths, folder })
    })
  }

  const state: ViewState = left ? 'left' : p.backend !== 'up' ? p.backend : ready ? 'ready' : 'loading'

  if (failed !== null)
    return (
      <div className="vbody" data-view-state="failed">
        <div className="vstrip">
          <Notice tone="error" title={`${p.pluginName} could not open this view`} actions={[{ label: 'Try again', primary: true, onClick: p.reload }]}>
            {failed}
          </Notice>
        </div>
      </div>
    )
  if (paused)
    return (
      <div className="vbody" data-view-state="paused">
        <div className="vleft">
          <div className="al-empty">
            <Icon name="warn" />
            <b>{`${p.pluginName}’s page was paused`}</b>
            <span>It took the keyboard without your click, so agentloft gave the keys back to where you were and paused it.</span>
            <button type="button" className="al-small al-primary" onClick={p.reload}>
              <Icon name="refresh" />
              Show it again
            </button>
          </div>
        </div>
      </div>
    )
  if (left)
    return (
      <div className="vbody" data-view-state="left">
        <div className="vleft">
          <div className="al-empty">
            <Icon name="warn" />
            <b>This view left its page</b>
            <span>{`${p.pluginName}’s page went to another address, so agentloft closed it. Nothing it showed was kept.`}</span>
            <button
              type="button"
              className="al-small al-primary"
              onClick={p.reload}
            >
              <Icon name="refresh" />
              Reload
            </button>
          </div>
        </div>
      </div>
    )
  return (
    <div className="vbody" data-view-state={state}>
      {state === 'loading' && silent ? (
        <div className="vstrip">
          <Notice tone="error" title={`${p.pluginName}’s page did not load`} actions={[{ label: 'Try again', primary: true, onClick: p.reload }]}>
            {`The plugin runs, but its page has not answered.${p.guest ? '' : ' Its log, in Settings › Plugins, may say why.'}`}
          </Notice>
        </div>
      ) : state === 'loading' ? (
        <output className="vload">{`Starting ${p.pluginName}…`}</output>
      ) : null}
      {state === 'restarting' ? (
        <div className="vstrip">
          <Notice tone="info" icon="refresh" title={`${p.pluginName} is restarting`}>
            Its backend stopped answering. The page waits here and picks up where it was.
          </Notice>
        </div>
      ) : null}
      {state === 'stopped' ? (
        <div className="vstrip">
          <Notice
            tone="error"
            title={`${p.pluginName} stopped`}
            actions={[
              ...(p.onStart ? [{ label: 'Start again', primary: true, onClick: p.onStart }] : []),
              ...(p.onLog ? [{ label: 'Show log', onClick: p.onLog }] : []),
            ]}
          >
            This view is frozen until it starts again.
          </Notice>
        </div>
      ) : null}
      {attached ? (
        <iframe
          ref={frame}
          src={src ?? undefined}
          sandbox="allow-scripts"
          title={`${p.title}, a view from ${p.pluginName}`}
          inert={state === 'restarting' || state === 'stopped' || held}
          hidden={state === 'loading'}
        />
      ) : null}
      {state === 'ready' && p.onDrop ? (
        <DropCover
          on={covered}
          place={(x, y, ms) => places.current.ask((n) => channel.current?.send({ t: 'drag', n, x, y }), ms)}
          onEnd={() => {
            setCovered(false)
            channel.current?.send({ t: 'drag' })
          }}
          onDrop={dropped}
          onLate={() => p.onNoUpload?.(`${p.pluginName} did not say in time where the files go, so nothing was taken. Drop them again.`)}
        />
      ) : null}
    </div>
  )
}
