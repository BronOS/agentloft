// Uploads into the project (docs/ux/screens/files.html): the daemon looks at the names first, the person says what becomes
// of the ones that are taken, then the files go up with a line among the toasts. Where they go and what they are called
// there is the daemon's word; nothing is written over unless the person says Replace.

import type { FilesEndUploadResult, TakenName, UploadBegun } from '@agentloft/sdk/protocol.gen.ts'
import { UPLOAD_FILES_MAX } from '@agentloft/sdk/protocol.gen.ts'
import { plainName, why } from '../context.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { asking } from '../ui/asking.tsx'
import { toast } from '../ui/toast.tsx'
import { moving, type Moving } from './moving.tsx'
import { parts } from './names.ts'
import { sendAll, sizeOf, type Item, type Job, type Sending } from './send.ts'
import { Ask, Taken, type Choice } from './Taken.tsx'

export interface Upload {
  project: string
  /** Relative to the project; empty for its own folder. */
  folder: string
  files: readonly Item[]
  /** The view whose page asks. */
  view?: number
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

/** Uploads the files, and says itself how that went. */
export async function upload(session: Session, up: Upload, told: Told): Promise<Uploaded> {
  const nowhere = up.files.map(() => null)
  const client = session.client
  const to = plainName(up.folder === '' ? told.projectName : `${up.folder}/`)
  // A repository's own folder in a chosen one: thousands of files that git alone writes. The daemon takes none of them.
  const all = up.files.map((item, at) => ({ ...item, at })).filter(({ path }) => !path.split('/').some((name) => name.toLowerCase() === '.git'))
  const failed = (error: { code: string; reason?: string; message: string }, words = error.message): Uploaded => {
    toast(words, { error: true })
    return { paths: nowhere, error }
  }
  if (!client) return failed({ code: 'unavailable', message: 'agentloft is not connected' })
  if (up.files.length === 0) return { paths: [] }
  if (all.length === 0) return failed({ code: 'refused', reason: 'denied', message: 'Nothing was uploaded: a .git folder is git’s alone' })
  if (all.length > UPLOAD_FILES_MAX)
    return failed({ code: 'limited', reason: 'tooBig', message: `${tooMany(UPLOAD_FILES_MAX, number(all.length))}. Upload a smaller folder, or pack it into an archive first.` })
  const what = all.length === 1 ? plainName(parts(all[0]!.path).name) : count(all.length, 'file')

  const stop = new AbortController()
  const given = told.signal ? AbortSignal.any([told.signal, stop.signal]) : stop.signal
  if (told.asks !== undefined) {
    const yes = await asking<boolean>((answer) => <Ask who={told.asks!} what={what} to={to} signal={given} onAnswer={answer} />)
    if (!yes) return { paths: nowhere, cancelled: true }
  }
  const way = travel(session, client, `Uploading ${what} to ${to}`, () => stop.abort(), given)
  let begun: UploadBegun | null = null
  const paths: (string | null)[] = [...nowhere]
  try {
    const { project, folder, view } = up
    const files = all.map(({ path, file }) => ({ path, size: sizeOf(file) }))
    if (new TextEncoder().encode(JSON.stringify(files)).length > NAMES_MAX) throw new Error(NAMES_LONG)
    begun = await client.call('files.upload', {
      project,
      folder,
      files,
      ...(view === undefined ? {} : { view }),
    })
    const wrong = new Map(begun.refused.map((r) => [r.file, r.why]))
    const chosen = await choices(begun.taken, to, way.signal)
    // Nobody closed the question: it went with the connection.
    if (way.lost()) throw new Error(LOST)
    if (!chosen) return { paths, cancelled: true }
    const jobs: Job[] = []
    let skipped = 0
    for (const [index, { file }] of all.entries()) {
      if (wrong.has(index)) continue
      const how = chosen.get(index) ?? 'both'
      if (how === 'skip') skipped++
      else jobs.push({ index, file, replace: how === 'replace' })
    }
    const total = jobs.reduce((sum, { file }) => sum + file.size, 0)
    const heard = (sent: number) => {
      way.go(sent, total)
      told.heard?.(sent, total)
    }
    heard(0)
    const { sent, over }: Sending = jobs.length > 0 ? await sendAll(client, begun.upload, jobs, way.signal, heard) : { sent: new Map(), over: null }
    for (const [index, how] of sent) {
      if ('path' in how) paths[all[index]!.at] = how.path
      else wrong.set(index, how.why)
    }
    if (over !== null || way.signal.aborted) {
      // Only then is nothing half done left; and a file whose last answer was cut off may be in its place.
      const { upload: ended } = begun
      begun = null
      for (const { file, path } of await endUpload(client, ended)) paths[all[file]!.at] = path
    }
    const there = paths.filter((p) => p !== null)
    if (way.signal.aborted && !way.lost()) {
      toast(there.length > 0 ? `Upload cancelled. ${areIn(there, to)} already.` : 'Upload cancelled. Nothing half done is left.')
      return { paths, cancelled: true }
    }
    const others = there.length > 0 ? `${areIn(there, to, 'other file')}.` : ''
    const missing = [...new Set([...jobs.map(({ index }) => index), ...wrong.keys()])].filter((index) => paths[all[index]!.at] === null)
    if ((over !== null || way.lost()) && missing.length > 0) {
      const words = way.lost() ? LOST : why(over)
      const name = missing.length === 1 ? plainName(parts(all[missing[0]!]!.path).name) : count(missing.length, 'file')
      const how = failed({ code: 'failed', message: words }, `${name} did not go up: ${words}${others && `. ${others}`}`)
      return there.length > 0 ? { paths } : how
    }
    const [first] = wrong
    if (first) {
      const name = plainName(parts(all[first[0]]!.path).name)
      toast(`${wrong.size === 1 ? `${name} was not uploaded` : `${number(wrong.size)} files were not uploaded, ${name} the first`}: ${first[1]}.${others && ` ${others}`}`, { error: true })
      if (there.length === 0) return { paths, error: { code: 'failed', message: first[1] } }
    } else if (there.length > 0) toast(areIn(there, to))
    else if (skipped > 0) toast('Nothing was uploaded: you skipped them all')
    return { paths }
  } catch (e) {
    // Nothing went up yet: the daemon refused it, or the connection went while the person was asked.
    const words = way.lost() ? LOST : why(e)
    const { code, reason } = e as { code?: string; reason?: string }
    return failed({ code: code ?? 'failed', ...(reason ? { reason } : {}), message: words }, `${what} did not go up: ${words}`)
  } finally {
    way.end()
    if (begun) void endUpload(client, begun.upload)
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
    go: (sent: number, total: number) => {
      const at = { text, at: { sent, total } }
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
