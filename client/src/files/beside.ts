// What the page of an opener reaches beside its file (ADR 0079): pictures, whether a file is there, a link that the person
// follows, a picture they paste, and a little that is kept for the next page of the same pane. The daemon finds every path and
// has the rules; here is the person's side of it, their questions and what they are told, and what the page may hear: never a
// folder, and one word for every file that it cannot have.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesFollowed, JsonValue, PictureAdded, WireError } from '@agentloft/sdk/protocol.gen.ts'
import { plain, why } from '../context.ts'
import { refusalWords, type Actions } from '../main/actions.ts'
import type { PageError } from '../plugins/channel.ts'
import { acts } from '../plugins/gesture.ts'
import type { By, PluginNotices } from '../plugins/notices.tsx'
import type { Link, PageNear } from '../plugins/pageFile.ts'
import type { Session } from '../session/session.ts'
import { toast } from '../ui/toast.tsx'
import { PAUSES, take } from './bytes.ts'
import { askToMake, askToSavePicture } from './MakeFile.tsx'
import { openerWords, parts } from './names.ts'
import { openInSystem } from './system.ts'

/** The pictures this window fetches at once: the daemon has 8 places for their bytes on the way, and one that was given up may
 * keep its place for a moment. */
export const PICTURES_AT_ONCE = 6
/** Of these one page's: it leaves a place to the others, and they wait behind no more than so many of its. */
export const PICTURES_OF_ONE = 5
/** The questions which files are there, at once, of one page: the daemon counts them for each pane. */
const ASKS_AT_ONCE = 2
/** The most the paths of one question may be on the socket, in bytes: the daemon closes the connection of a longer message. */
const PATHS_MAX = 1 << 20
/** How long a daemon that is busy is asked again, in all. */
const BUSY_MS = 60_000
/** The longest one wait it asks for is followed. */
const LONGEST_MS = 3000
/** How long it may take with one picture. */
const DEADLINE = 60_000
/** So many links of a plugin's are asked about in this time, as many as the daemon lets one ask for without a click. */
const LINKS = 3
const LINKS_MS = 10_000
/** The most characters of a page's own words for a path that are shown. */
const SHOWN = 120

const failed = (message: string, reason?: string): PageError => ({ code: 'failed', ...(reason === undefined ? {} : { reason }), message })
const NOT_THERE = failed('there is no such file', 'notFound')
const AWAY: PageError = { code: 'unavailable', message: 'the window lost its connection, or shows another file' }
const BUSY: PageError = { code: 'limited', reason: 'busy', message: 'too much at once: ask again in a moment' }
const NO_LINK: PageError = { code: 'refused', reason: 'notAllowed', message: 'only files, and http and https addresses, are opened' }

/** The pane is closed, or shows another file by now: what came of it is nothing to the person. */
const movedOn = (e: unknown) => e instanceof ProtocolError && (e.reason === 'changed' || e.code === 'badParams')

/** A refusal as the page hears it, in words of this window's. */
function heard(e: unknown): PageError {
  if (e instanceof ConnectionClosed || movedOn(e)) return AWAY
  if (!(e instanceof ProtocolError)) return failed('it did not work')
  if (e.code === 'limited') return BUSY
  return e.code === 'refused' || e.reason === 'notFound' || e.reason === 'outside' ? NOT_THERE : failed('it did not work')
}

/** `most` jobs at once, the others in the order they came. */
export class Line {
  #free: number
  readonly #waiting: (() => void)[] = []

  constructor(most: number) {
    this.#free = most
  }

  /** Null: `signal` ended it before its turn. */
  async run<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T | null> {
    if (signal.aborted) return null
    if (this.#free > 0) this.#free--
    else if (!(await this.#turn(signal))) return null
    try {
      return await job()
    } finally {
      const next = this.#waiting.shift()
      if (next) next()
      else this.#free++
    }
  }

  #turn(signal: AbortSignal): Promise<boolean> {
    return new Promise((done) => {
      const go = () => {
        signal.removeEventListener('abort', leave)
        done(true)
      }
      const leave = () => {
        this.#waiting.splice(this.#waiting.indexOf(go), 1)
        done(false)
      }
      this.#waiting.push(go)
      signal.addEventListener('abort', leave, { once: true })
    })
  }
}

/** What all pages of a window share. */
class Shared {
  readonly pictures = new Line(PICTURES_AT_ONCE)
  /** One question to the person at a time. */
  readonly questions = new Line(1)
  /** By a plugin's id: when its pages last had links asked about. */
  readonly asked = new Map<string, number[]>()
  /** By the pane's file, which goes on to others: a value is for one generation of it. */
  readonly kept = new Map<number, { generation: number; value: JsonValue }>()

  constructor({ subscribe, getView }: NearDeps['session']) {
    subscribe(() => {
      // Null between two connections: the pages of the next one want what was kept.
      const open = getView().model?.files
      if (open) for (const id of this.kept.keys()) if (!(id in open)) this.kept.delete(id)
    })
  }
}
const all = new WeakMap<object, Shared>()

export interface NearDeps {
  session: Pick<Session, 'call' | 'getView' | 'subscribe'>
  actions: Pick<Actions, 'showOpened' | 'openAddress'>
  notices: Pick<PluginNotices, 'ask'>
  fetch?: typeof globalThis.fetch
  pause?: (ms: number) => Promise<void>
}

/** A web address, as it is opened; false: it is of a kind that is not; null: a path. */
export function webAddress(path: string): string | false | null {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(path)) return null
  try {
    const u = new URL(path)
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '' ? u.href : false
  } catch {
    return false
  }
}

/** A link in `file` as the person is asked about it: with the file's folder in front, and else as the page wrote it, for the daemon
 * alone says where a `..` leads. From the project's folder, but near a file in an allowed folder it is the whole path. */
const named = (file: string, link: string) => (link.startsWith('/') ? link.replace(/^\/+/, '') : parts(file).dir + link)

/** The paths in as many parts as go in one message each. What a path is there says only its text: a sign may be six bytes. */
function* messages(paths: readonly string[]): Generator<string[]> {
  let part: string[] = []
  let size = 0
  for (const path of paths) {
    const its = new TextEncoder().encode(JSON.stringify(path)).length + 1
    if (size + its > PATHS_MAX) {
      yield part
      part = []
      size = 0
    }
    part.push(path)
    size += its
  }
  yield part
}

/** Waits for a daemon that is busy, `ms` or a little; false once it has been long enough. */
function patience(pause: (ms: number) => Promise<void>): (ms: number | undefined) => Promise<boolean> {
  let waited = 0
  return async (ms) => {
    const wait = Math.min(LONGEST_MS, Math.max(PAUSES[0], ms ?? 0))
    if ((waited += wait) > BUSY_MS) return false
    await pause(wait)
    return true
  }
}

/** For the page of one generation of a pane's file. */
export function nearFile({ id, generation }: Pick<FileInfo, 'id' | 'generation'>, d: NearDeps): PageNear {
  const { session, actions, notices } = d
  const get = d.fetch ?? ((...a: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...a))
  const pause = d.pause ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const at = { file: id, generation }
  let shared = all.get(session)
  if (!shared) all.set(session, (shared = new Shared(session)))
  const { pictures, questions, asked, kept } = shared
  const mine = new Line(PICTURES_OF_ONE)
  const asks = new Line(ASKS_AT_ONCE)
  /** The person said no to a picture that this page wanted saved by itself, or the page ended with the question unanswered,
   * which could go on without end: it asks no more until they paste one. */
  let refused = false
  /** The links on their way, by what they are: the second click of two at once is the first one's. */
  const going = new Map<string, Promise<PageError | null>>()
  /** As it is called now. */
  const pane = (): FileInfo | undefined => session.getView().model?.files[id]
  /** Whose page it is, for a question. */
  const who = (): By => {
    const file = pane()
    const name = (file && openerWords(file, session.getView().model?.plugins ?? null)) ?? 'A plugin'
    return [file?.opener.kind === 'plugin' ? file.opener.plugin : '', name]
  }
  const project = () => {
    const { model } = session.getView()
    return model?.projects.find((p) => p.id === model.files[id]?.project)?.name ?? 'this project'
  }

  const picture = async (path: string, signal: AbortSignal): ReturnType<PageNear['picture']> => {
    const wait = patience(pause)
    for (let n = 0; !signal.aborted; ) {
      try {
        const is = await session.call('files.picture', { ...at, path })
        // Also when the page gave up meanwhile: a token that nobody spends counts against the whole window for a while.
        const bytes = await take(get, is, signal)
        if (bytes === 'busy') {
          if (!(await wait(undefined))) return { error: BUSY }
          continue
        }
        if (bytes !== null) return { bytes, type: is.type }
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== 'limited') return { error: heard(e) }
        if (!(await wait(e.retryMs))) return { error: BUSY }
        continue
      }
      if (signal.aborted) break
      const again = PAUSES[n++]
      if (again === undefined) return { error: failed('the picture changed each time it was read', 'stale') }
      await pause(again)
    }
    return { error: AWAY }
  }

  const hasFiles = async (paths: string[], signal: AbortSignal): ReturnType<PageNear['hasFiles']> => {
    const wait = patience(pause)
    const left = [...messages(paths)]
    const there: boolean[] = []
    while (!signal.aborted) {
      try {
        there.push(...(await session.call('files.beside', { ...at, paths: left[0]! })).there)
        left.shift()
        if (left.length === 0) return { there }
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== 'limited') return { error: heard(e) }
        if (!(await wait(e.retryMs))) return { error: BUSY }
      }
    }
    return { error: AWAY }
  }

  /** Opens the file a link leads to, made first when it is not there and the person wants it. */
  const openFile = async (link: Link, signal: AbortSignal): Promise<PageError | null> => {
    const home = pane()?.project ?? ''
    const go = (path: string) => session.call('files.follow', { ...at, ...link, path })
    // Also when its page is gone: the file may have taken the place of this one.
    const show = async (it: FilesFollowed) => (it.kind === 'opened' ? (await actions.showOpened(it.opened, home), true) : false)
    let it = await go(link.path)
    if (it.kind === 'missing' && it.makes !== undefined && !signal.aborted) {
      const { makes } = it
      const make = async () => {
        let path: string
        try {
          path = (await session.call('files.make', { ...at, path: link.path, makes })).path
        } catch (e) {
          // Also when somebody else made it by now, or the link leads elsewhere: the yes was to a new file there, and to nothing else.
          if (!movedOn(e)) toast(`${plain(makes, SHOWN)} was not made: ${why(e)}`, { error: true })
          const no = heard(e)
          return no.code === 'failed' ? NOT_THERE : no
        }
        // By its own path: a link on the way may be turned meanwhile.
        it = await go(`/${path}`)
        // The app's door asks for the person's act, which is their yes. A pane takes the keys, and cannot under a question.
        return it.kind === 'opened' && it.opened.kind === 'system' && (await show(it)) ? 'opened' : 'made'
      }
      const said = await askToMake(makes, project(), signal, make)
      if (said === null) return NOT_THERE
      if (said === 'opened') return null
      if (said !== 'made') return said
    }
    if (await show(it)) return null
    if (signal.aborted) return AWAY
    toast(`Nothing opened: “${plain(link.path, SHOWN)}” is not there, or ${project()} may not show it.`, { error: true })
    return NOT_THERE
  }

  /** Asks the person about a link that they may not have clicked. */
  const mayFollow = async (path: string, web: boolean, signal: AbortSignal): Promise<PageError | null> => {
    const by = who()
    const now = performance.now()
    const recent = (asked.get(by[0]) ?? []).filter((t) => now - t < LINKS_MS)
    if (recent.length >= LINKS) return BUSY
    asked.set(by[0], [...recent, now])
    return (await notices.ask(by, { kind: 'follow', path, web }, signal)) ? null : { code: 'cancelled', message: 'the person did not want it opened' }
  }

  const follow = async (link: Link, acted: boolean, signal: AbortSignal): Promise<PageError | null> => {
    const web = webAddress(link.path)
    let { path } = link
    try {
      if (web === false) return NO_LINK
      if (!acted) {
        const file = pane()?.path ?? ''
        const to = web ?? named(file, path)
        const no = await mayFollow(to, web !== null, signal)
        if (no || signal.aborted) return no ?? AWAY
        // What they read is what opens, also when this file was moved meanwhile. In an allowed folder only the link leads there.
        if (web === null && !to.startsWith('/')) path = `/${to}`
        else if (web === null && pane()?.path !== file) {
          toast('Nothing opened: the file with the link was moved. Follow it again.', { error: true })
          return AWAY
        }
      }
      if (web === null) return await openFile({ ...link, path }, signal)
      await actions.openAddress(web, link.split ? id : undefined)
      return null
    } catch (e) {
      if (web || !movedOn(e)) toast(`It did not open. ${refusalWords(e)}`, { error: true })
      return heard(e)
    } finally {
      // The act was left for the system's app, also by a link that is not opened.
      if (acted && openInSystem) acts.spend()
    }
  }

  /** The picture's path once it is saved. */
  const save = async (name: string, bytes: ArrayBuffer, signal: AbortSignal): Promise<string> => {
    const wait = patience(pause)
    for (;;) {
      signal.throwIfAborted()
      try {
        const { token } = await session.call('files.addPicture', { ...at, name, size: bytes.byteLength })
        // No second try when no answer comes: it may be there, and would be there twice.
        const answer = await get(`/u/${token}`, { method: 'PUT', body: bytes, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(DEADLINE)]) }).catch(() => null)
        if (answer?.status === 200) return ((await answer.json()) as PictureAdded).path
        if (answer?.status === 204) throw new Error('the connection to agentloft ended, or the pane shows another file')
        const said = answer && ((await answer.json().catch(() => null)) as { error: WireError } | null)
        if (!said) throw new Error('agentloft did not answer. Look in the folder images beside the file')
        throw new ProtocolError(said.error.code, said.error.message, said.error.retryMs, undefined, said.error.reason)
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== 'limited' || !(await wait(e.retryMs))) throw e
      }
    }
  }

  return {
    picture: async (path, signal) => (await mine.run(signal, () => pictures.run(signal, () => picture(path, signal)))) ?? { error: AWAY },
    hasFiles: async (paths, signal) => (await asks.run(signal, () => hasFiles(paths, signal))) ?? { error: AWAY },
    follow(link, acted, signal) {
      const key = JSON.stringify([link.path, link.line, link.split])
      const same = acted ? undefined : going.get(key)
      if (same) return same
      const how = follow(link, acted, signal).finally(() => going.get(key) === how && going.delete(key))
      going.set(key, how)
      return how
    },
    async addPicture(name, bytes, acted, signal) {
      if (acted) refused = false
      else {
        const yes = await questions.run(signal, async () => {
          if (refused) return false
          const said = await askToSavePicture(who()[1], parts(pane()?.path ?? '').name, signal)
          if (!said) refused = true
          return said
        })
        if (!yes) return { error: { code: 'cancelled', message: 'the person did not want it saved' } }
      }
      try {
        return { path: await save(parts(name.replaceAll('\\', '/')).name, bytes, signal) }
      } catch (e) {
        if (signal.aborted) return { error: AWAY }
        if (!movedOn(e)) toast(`The picture was not saved: ${why(e)}`, { error: true })
        const reason = e instanceof ProtocolError && (e.reason === 'notPicture' || e.reason === 'tooBig') ? e.reason : undefined
        return { error: reason ? { code: 'refused', reason, message: 'only a PNG, JPEG, GIF, WebP or AVIF picture of at most 20 MiB is saved' } : failed('the picture was not saved') }
      }
    },
    kept: () => {
      const had = kept.get(id)
      return had?.generation === generation ? had.value : undefined
    },
    keep: (value) => {
      const open = session.getView().model?.files
      // The last word of a page may come when its pane is closed, or has another file.
      if (open && open[id]?.generation !== generation) return
      kept.set(id, { generation, value })
    },
  }
}
