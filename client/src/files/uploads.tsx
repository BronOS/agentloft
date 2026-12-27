// Uploads into the project (docs/ux/screens/files.html): the daemon looks at the names first, the person says what becomes
// of the ones that are taken, then the files go up with a line among the toasts. Where they go and what they are called
// there is the daemon's word; nothing is written over unless the person says Replace.
//
// What is dropped in the desktop app on this computer goes the same way, but for the bytes: the daemon copies the files from
// where they are. Where that is the app says, for the very files that were dropped, and no page.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { CopyData, FilesEndUploadResult, RefusedFile, TakenName } from '@agentloft/sdk/protocol.gen.ts'
import { UPLOAD_FILES_MAX } from '@agentloft/sdk/protocol.gen.ts'
import { plainName, why } from '../context.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { asking } from '../ui/asking.tsx'
import { toast } from '../ui/toast.tsx'
import { moving, type Moving } from './moving.tsx'
import { parts } from './names.ts'
import { filesIn, type Top } from './dropped.ts'
import { sendAll, sizeOf, type Item, type Sending } from './send.ts'
import { Ask, Taken, type Choice } from './Taken.tsx'

export interface Upload {
  project: string
  /** Relative to the project; empty for its own folder. */
  folder: string
  files: readonly Item[]
  /** The view whose page asks. */
  view?: number
  /** The person dropped them. `leftOut`: how much of it the browser could not read. */
  dropped?: { leftOut: number }
}

export interface Drop extends Omit<Upload, 'files' | 'dropped'> {
  tops: readonly Top[]
}

export interface Told {
  /** What the project is called: its own folder has no other name. */
  projectName: string
  /** Aborts when who asked gives up on it. */
  signal?: AbortSignal
  heard?: (sent: number, total: number) => void
  /** Not the person's own click as far as this window knows: it asks first, in this one's name. */
  asks?: string
}

/** How it ended for who asked: where each file is, in order; null for one that is nowhere. `cancelled`: by the person. */
export type Uploaded = { paths: (string | null)[]; cancelled?: true; error?: { code: string; reason?: string; message: string } }

export const LOST = 'the connection to agentloft ended'

/** The most the names of one upload may be on the socket, in bytes: the daemon takes no longer message. */
const NAMES_MAX = 1 << 20
const NAMES_LONG = 'their names are too long together. Upload the folders one by one'

const number = (n: number) => n.toLocaleString('en-US')
const count = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${number(n)} ${one}s`)
/** Why more files than `most` do not go. */
export const tooMany = (most: number, there: string) => `Up to ${number(most)} files go up at once, and there are ${there}`
/** "a.md is in docs/", "3 files are in docs/": the files at `there`, by the names they have now. */
const areIn = (there: readonly string[], to: string, files = 'file') =>
  `${there.length === 1 ? plainName(parts(there[0]!).name) : count(there.length, files)} ${there.length === 1 ? 'is' : 'are'} in ${to}`

/** Ends an upload: the files that are in their places, by their numbers. When it answers, nothing half done is left. */
export const endUpload = (client: LiveClient, id: number, discard = false): Promise<FilesEndUploadResult['files']> =>
  client.call('files.endUpload', { upload: id, ...(discard ? { discard } : {}) }).then(
    ({ files }) => files,
    () => [],
  )

/** One file on its way, by its number in the daemon's list. */
interface Going {
  index: number
  replace: boolean
}

/** What the daemon found when it looked at the files. */
interface Begun {
  upload: number
  taken: TakenName[]
  refused: RefusedFile[]
  /** Each file as it was named here, by its number. */
  names: readonly string[]
  sizes: readonly number[]
  leftOut: number
}

/** How the bytes come to their places, and what that is called. */
interface Means {
  begin(client: LiveClient): Promise<Begun>
  go(client: LiveClient, upload: number, going: readonly Going[], skipped: readonly number[], signal: AbortSignal, heard: (sent: number) => void): Promise<Sending>
  /** Where the files are is told only when it ends. */
  toldAtEnd: boolean
  verb: 'upload' | 'copy'
  doing: string
  done: string
  /** "a.md did not go up" */
  not: string
}

const UPLOADING = { toldAtEnd: false, verb: 'upload', doing: 'Uploading', done: 'uploaded', not: 'did not go up' } as const
const COPYING = { toldAtEnd: true, verb: 'copy', doing: 'Copying', done: 'copied', not: 'could not be copied' } as const

const whatOf = (paths: readonly string[], one = 'file') => (paths.length === 1 ? plainName(parts(paths[0]!).name) : count(paths.length, one))

const without = (leftOut: number, done: string) => (leftOut === 0 ? '' : `, without ${leftOut === 1 ? 'one link or file' : `${number(leftOut)} links or files`} that could not be ${done}`)

const refusal = (error: { code: string; reason?: string; message: string }, files: number, words = error.message): Uploaded => {
  toast(words, { error: true })
  return { paths: Array.from({ length: files }, () => null), error }
}

/** Uploads the files, and says itself how that went. */
export async function upload(session: Session, up: Upload, told: Told): Promise<Uploaded> {
  // A repository's own folder in a chosen one: thousands of files that git alone writes. The daemon takes none of them.
  const all = up.files.map((item, at) => ({ ...item, at })).filter(({ path }) => !path.split('/').some((name) => name.toLowerCase() === '.git'))
  if (up.files.length === 0) return up.dropped ? refusal({ code: 'failed', message: `Nothing was uploaded: there are no files in it${up.dropped.leftOut > 0 ? ' that can be read' : ''}` }, 0) : { paths: [] }
  if (all.length === 0) return refusal({ code: 'refused', reason: 'denied', message: 'Nothing was uploaded: a .git folder is git’s alone' }, up.files.length)
  if (all.length > UPLOAD_FILES_MAX) {
    // The rest of a dropped folder was not looked at.
    const there = up.dropped ? 'more' : number(all.length)
    return refusal({ code: 'limited', reason: 'tooBig', message: `${tooMany(UPLOAD_FILES_MAX, there)}. Upload a smaller folder, or pack it into an archive first.` }, up.files.length)
  }
  const { project, folder, view } = up
  const names = all.map(({ path }) => path)
  const how = await run(session, up, told, whatOf(names), {
    ...UPLOADING,
    begin: async (client) => {
      const files = all.map(({ path, file }) => ({ path, size: sizeOf(file) }))
      if (new TextEncoder().encode(JSON.stringify(files)).length > NAMES_MAX) throw new Error(NAMES_LONG)
      const begun = await client.call('files.upload', { project, folder, files, ...(view === undefined ? {} : { view }) })
      return { ...begun, names, sizes: all.map(({ file }) => file.size), leftOut: up.dropped?.leftOut ?? 0 }
    },
    go: (client, id, going, _, signal, heard) => sendAll(client, id, going.map(({ index, replace }) => ({ index, replace, file: all[index]!.file })), signal, heard),
  })
  // As they were given, those of a repository's folder too.
  const paths: (string | null)[] = up.files.map(() => null)
  for (const [index, { at }] of all.entries()) paths[at] = how.paths[index] ?? null
  return { ...how, paths }
}

/** What the person dropped on the project: copied by the daemon where the app knows the paths, uploaded everywhere else. */
export async function drop(session: Session, dropped: Drop, told: Told): Promise<Uploaded> {
  const { tops, ...to } = dropped
  // The system's own answer for the very file that was dropped. A picture out of a browser's page is on no disk.
  const paths = tops.map(({ file }) => (file && bridge?.pathOf?.(file)) || '')
  if (paths.some((path) => path === '')) {
    try {
      const { files, leftOut } = await filesIn(tops)
      return await upload(session, { ...to, files, dropped: { leftOut } }, told)
    } catch (e) {
      return refusal({ code: 'failed', message: `Nothing was uploaded: ${why(e)}` }, 0)
    }
  }
  const { project, folder, view } = to
  return run(session, to, told, whatOf(paths, 'item'), {
    ...COPYING,
    begin: async (client) => {
      const begun = await client.call('files.copy', { project, folder, paths, ...(view === undefined ? {} : { view }) })
      return { ...begun, names: begun.files }
    },
    go: copyAll,
  })
}

/** Has the daemon copy the files; it answers soon when `signal` ends it. */
async function copyAll(client: LiveClient, id: number, going: readonly Going[], skip: readonly number[], signal: AbortSignal, heard: (sent: number) => void): Promise<Sending> {
  const offs: (() => void)[] = []
  try {
    const over = new Promise<CopyData | null>((resolve) => {
      signal.addEventListener('abort', () => resolve(null), { once: true })
      if (signal.aborted) resolve(null)
      offs.push(
        client.on('files.copy.progress', (data) => {
          if (data.upload !== id) return
          heard(data.sent)
          if (data.done) resolve(data)
        }),
      )
    })
    await client.call('files.startCopy', { upload: id, skip: [...skip], replace: going.flatMap(({ index, replace }) => (replace ? [index] : [])) })
    const data = await over
    return { sent: new Map(data?.failed.map((f) => [f.file, { why: f.why }])), over: data?.error === undefined ? null : new Error(data.error) }
  } catch (e) {
    return { sent: new Map(), over: e }
  } finally {
    for (const off of offs) off()
  }
}

async function run(session: Session, up: { folder: string }, told: Told, asked: string, means: Means): Promise<Uploaded> {
  const client = session.client
  const to = plainName(up.folder === '' ? told.projectName : `${up.folder}/`)
  if (!client) return refusal({ code: 'unavailable', message: 'agentloft is not connected' }, 0)
  const stop = new AbortController()
  const given = told.signal ? AbortSignal.any([told.signal, stop.signal]) : stop.signal
  if (told.asks !== undefined) {
    const yes = await asking<boolean>((answer) => <Ask who={told.asks!} what={asked} to={to} signal={given} onAnswer={answer} />)
    if (!yes) return { paths: [], cancelled: true }
  }
  const way = travel(session, client, `${means.doing} ${asked} to ${to}`, () => stop.abort(), given)
  let open: number | null = null
  let paths: (string | null)[] = []
  try {
    const begun = await means.begin(client)
    const { names, sizes } = begun
    open = begun.upload
    paths = names.map(() => null)
    const wrong = new Map(begun.refused.map((r) => [r.file, r.why]))
    const chosen = await choices(begun.taken, to, way.signal)
    // Nobody closed the question: it went with the connection.
    if (way.lost()) throw new Error(LOST)
    if (!chosen) return { paths, cancelled: true }
    const going: Going[] = []
    const skipped: number[] = []
    for (const index of names.keys()) {
      if (wrong.has(index)) continue
      const how = chosen.get(index) ?? 'both'
      if (how === 'skip') skipped.push(index)
      else going.push({ index, replace: how === 'replace' })
    }
    const total = going.reduce((sum, { index }) => sum + sizes[index]!, 0)
    const text = `${means.doing} ${whatOf(names)} to ${to}`
    const heard = (sent: number) => {
      way.go(sent, total, text)
      told.heard?.(sent, total)
    }
    heard(0)
    const { sent, over }: Sending = going.length > 0 ? await means.go(client, begun.upload, going, skipped, way.signal, heard) : { sent: new Map(), over: null }
    for (const [index, how] of sent) {
      if ('path' in how) paths[index] = how.path
      else wrong.set(index, how.why)
    }
    if (means.toldAtEnd || over !== null || way.signal.aborted) {
      // Only then is nothing half done left; and a file whose last answer was cut off may be in its place.
      open = null
      for (const { file, path } of await endUpload(client, begun.upload)) paths[file] = path
    }
    const there = paths.filter((p) => p !== null)
    if (way.signal.aborted && !way.lost()) {
      const which = means.verb === 'copy' ? 'Copy' : 'Upload'
      toast(there.length > 0 ? `${which} cancelled. ${areIn(there, to)} already.` : `${which} cancelled. Nothing half done is left.`)
      return { paths, cancelled: true }
    }
    const others = there.length > 0 ? `${areIn(there, to, 'other file')}${without(begun.leftOut, means.done)}.` : ''
    const missing = [...new Set([...going.map(({ index }) => index), ...wrong.keys()])].filter((index) => paths[index] === null)
    if ((over !== null || way.lost()) && missing.length > 0) {
      const words = way.lost() ? LOST : why(over)
      const how = refusal({ code: 'failed', message: words }, names.length, `${whatOf(missing.map((index) => names[index]!))} ${means.not}: ${words}${others && `. ${others}`}`)
      return there.length > 0 ? { paths } : how
    }
    const [first] = wrong
    if (first) {
      const name = whatOf([names[first[0]]!])
      toast(`${wrong.size === 1 ? `${name} was not ${means.done}` : `${number(wrong.size)} files were not ${means.done}, ${name} the first`}: ${first[1]}.${others && ` ${others}`}`, { error: true })
      if (there.length === 0) return { paths, error: { code: 'failed', message: first[1] } }
    } else if (there.length > 0) toast(`${areIn(there, to)}${without(begun.leftOut, means.done)}`)
    else if (skipped.length > 0) toast(`Nothing was ${means.done}: you skipped them all`)
    return { paths }
  } catch (e) {
    // Nothing went yet: the daemon refused it, or the connection went while the person was asked.
    const words = way.lost() ? LOST : why(e)
    const { code, reason } = e as { code?: string; reason?: string }
    return refusal({ code: code ?? 'failed', ...(reason ? { reason } : {}), message: words }, paths.length, `${asked} ${means.not}: ${words}`)
  } finally {
    way.end()
    if (open !== null) void endUpload(client, open)
  }
}

/** The line of files on their way up, and what ends it: Cancel, who asked, or the connection. */
export function travel(session: Session, client: LiveClient, text: string, cancel: () => void, given: AbortSignal) {
  const lost = new AbortController()
  const off = session.onClient(() => {
    if (session.client !== client) lost.abort()
  })
  let line: Moving | null = null
  return {
    /** The line, from the first call on. */
    go: (sent: number, total: number, now = text) => {
      const at = { text: now, at: { sent, total } }
      if (line) line.go(at)
      else line = moving('upload', at, cancel)
    },
    signal: AbortSignal.any([given, lost.signal]),
    lost: () => lost.signal.aborted,
    /** Whether the person saw the line. */
    end: () => {
      off()
      return line?.end() ?? false
    },
  }
}

const kind = (name: TakenName) => (name.replace ? 'can' : 'cannot')

/** Asks about each taken name in turn, or about all at once; then what becomes of the files with such a name, by their
 * places in the list. Null: the person wants none of it. */
async function choices(taken: readonly TakenName[], to: string, signal: AbortSignal): Promise<Map<number, Choice> | null> {
  const said = new Map<number, Choice>()
  /** What was said for the others too: for the names that can be replaced, and for those that cannot. Replace is an answer for
   * the first alone, and what is said of the second after it leaves it as it is. */
  const rest: { can: Choice | null; cannot: Choice | null } = { can: null, cannot: null }
  for (const [n, name] of taken.entries()) {
    let choice: Choice | null = rest[kind(name)]
    if (choice === null) {
      const more = taken.slice(n + 1).filter((other) => rest[kind(other)] === null).length
      const answer = await asking<{ choice: Choice; all: boolean } | null>((say) => <Taken name={name} to={to} more={more} signal={signal} onAnswer={say} />)
      if (!answer) return null
      choice = answer.choice
      if (answer.all) {
        rest.can ??= choice
        if (choice !== 'replace') rest.cannot ??= choice
      }
    }
    for (const file of name.files) said.set(file, choice)
  }
  return said
}
