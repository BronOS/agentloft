// Downloads: the daemon gives a token on the socket, the browser fetches it as any download, and the daemon says on the
// socket how it goes, which a page cannot know by itself. One that takes a moment has a line among the toasts, with
// Cancel. Where the file is saved is the browser's business, so nothing here says it.

import { remoteWindow } from '@agentloft/sdk/bridge.ts'
import type { DownloadData, FilesDownloadResult } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore, type ReactNode } from 'react'
import { why } from '../context.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { Icon } from '../ui/kit.tsx'
import { pin, toast } from '../ui/toast.tsx'
import { held } from './held.ts'
import { parts, sizeWords } from './names.ts'
import './downloads.css'

/** One that is over sooner needs no words: the browser shows it itself. */
const SOON_MS = 600
/** The token is good for a minute, and a browser may ask the person first. */
const START_MS = 60_000
/** In a window of the app on another computer's daemon a download is taken only within 5 s of a press (the app's
 * `downloads.ts`), so for one that took longer to get ready the person presses once more. The rest of the 5 s is for the way there. */
const PRESS_MS = 3000
/** The app's word that it did not take one is here by then, however soon the daemon was done with it. */
const SAID_MS = 500

const nothing = () => {}

interface Way {
  text: string
  /** Ready, and waits for this press. */
  save?: () => void
  /** `null`: not known yet. */
  at: DownloadData | null
}

/** Asks for the file, or the folder, at `path`, and resolves once it is over, in whatever way. `pressed`: when the person
 * asked for it, by `performance.now()`. */
export async function download(session: Session, project: string, path: string, pressed = performance.now()): Promise<void> {
  let name = parts(path).name
  let way: Way = { text: `Preparing ${name}`, at: null }
  const heard = new Set<() => void>()
  const go = (next: Way) => {
    way = next
    for (const l of heard) l()
  }
  let cancelled = false
  /** Ends it at the daemon, once it has a number there. */
  let stop = nothing
  let cancel = nothing
  const dropped = new Promise<null>((resolve) => {
    cancel = () => {
      cancelled = true
      stop()
      resolve(null)
    }
  })
  let unpin: (() => void) | null = null
  const show = () => {
    unpin ??= pin(<Line read={() => way} on={(l) => (heard.add(l), () => void heard.delete(l))} cancel={cancel} />)
  }
  let timer = setTimeout(show, SOON_MS)
  let run: Run | null = null
  try {
    const client = session.client
    if (!client) throw new Error('agentloft is not connected')
    const asking = ask(client, project, path, () => cancelled)
    const got = await Promise.race([asking, dropped])
    if (!got) {
      // The daemon counts on for a moment. What comes of it is nobody's.
      asking.then((late) => late && end(client, late.download), nothing)
      return
    }
    name = got.name
    stop = () => end(client, got.download)
    // From now on, for it can end while it waits for the person too.
    run = follow(session, client, got, (d) => go({ text: `Downloading ${name}`, at: d }))
    if (remoteWindow && performance.now() - pressed > PRESS_MS) {
      clearTimeout(timer)
      show()
      const save = new Promise<null>((resolve) => go({ text: `${name} is ready`, at: null, save: () => resolve(null) }))
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stop()
          reject(new Error('it waited a minute for Save'))
        }, START_MS - 5000)
      })
      const before = await Promise.race([run.over, save, late, dropped]).finally(() => clearTimeout(timer))
      if (cancelled) return
      if (!before) go({ text: `Downloading ${name}`, at: null })
    }
    run.fetch()
    const how = await Promise.race([run.over, run.refused])
    clearTimeout(timer)
    const shown = unpin as (() => void) | null
    shown?.()
    if (how.state === 'failed') throw new Error(how.error ?? 'it broke off')
    // The daemon may be done with a small one before the app has said that it did not take it.
    if (remoteWindow && !cancelled) await Promise.race([run.refused, new Promise((r) => setTimeout(r, SAID_MS))])
    if (how.state === 'cancelled') {
      // Not by us: in the browser, or in the app's save dialog, where the person did it.
      if (cancelled) toast(`The download of ${name} is cancelled`)
    } else if (how.leftOut > 0) toast(`${name} is without ${how.leftOut === 1 ? 'one link or file' : `${how.leftOut} links or files`} that could not be put in`)
    // The line said that it runs, so it says that it ended too.
    else if (shown) toast(`${name} is downloaded`)
  } catch (e) {
    toast(`${name} did not download: ${why(e)}`, { error: true })
  } finally {
    clearTimeout(timer)
    run?.off()
    ;(unpin as (() => void) | null)?.()
  }
}

/** The token. The daemon reads the disk, so what is typed there and not saved is saved first; a download without it would
 * look whole. */
async function ask(client: LiveClient, project: string, path: string, cancelled: () => boolean): Promise<Got | null> {
  const [first, ...more] = (await held.settled?.(project, path)) ?? []
  if (cancelled()) return null
  if (first !== undefined) {
    const where = first === path ? 'it' : `${parts(first).name}${more.length ? ` and ${more.length} more` : ''}`
    throw new Error(`what you typed in ${where} is not saved, and the download would be without it. Look at the file first.`)
  }
  // Its folder may be taken back while it is counted: the daemon says so before it answers.
  const told = new Map<number, DownloadData>()
  const off = client.on('files.download.progress', (d) => void told.set(d.download, d))
  return client
    .call('files.download', { project, path })
    .then((got) => ({ ...got, before: told.get(got.download) }))
    .finally(off)
}

function end(client: LiveClient, id: number): void {
  client.call('files.cancelDownload', { download: id }).catch(nothing)
}

/** `before`: what the daemon said of it before it answered. */
type Got = FilesDownloadResult & { before: DownloadData | undefined }

interface Run {
  /** How it ended. A download ends with the connection it was asked on. */
  over: Promise<DownloadData>
  /** Rejects when the app did not take it. */
  refused: Promise<never>
  /** Starts it, unless it is over. */
  fetch(): void
  off(): void
}

/** Hears how a download goes until it ends. */
function follow(session: Session, client: LiveClient, got: Got, onWay: (d: DownloadData) => void): Run {
  const offs: (() => void)[] = []
  let late: ReturnType<typeof setTimeout> | undefined
  let ended = false
  const off = () => {
    ended = true
    clearTimeout(late)
    for (const o of offs.splice(0)) o()
  }
  let noAnswer = nothing
  const over = new Promise<DownloadData>((resolve, reject) => {
    const fail = (words: string) => {
      ended = true
      clearTimeout(late)
      reject(new Error(words))
    }
    noAnswer = () => fail('the browser did not ask for it')
    const connected = () => {
      if (session.client !== client) fail('the connection to agentloft ended')
    }
    const hear = (d: DownloadData | undefined) => {
      if (d?.download !== got.download) return
      clearTimeout(late)
      if (d.state === 'running') return onWay(d)
      ended = true
      resolve(d)
    }
    offs.push(client.on('files.download.progress', hear), session.onClient(connected))
    hear(got.before)
    connected()
  })
  const refused = new Promise<never>((_, reject) => {
    const no = remoteWindow?.onDownloadRefused?.((token) => {
      if (token === got.token) reject(new Error('the app saves a file only right after a click, or after Enter or Space. Try again that way.'))
    })
    if (no) offs.push(no)
  })
  // Looked at later, or never.
  over.catch(nothing)
  refused.catch(nothing)
  return {
    over,
    refused,
    fetch: () => {
      if (ended) return
      late = setTimeout(noAnswer, START_MS)
      fetchIt(got.token)
    },
    off,
  }
}

/** As a click on a link to it. The daemon's answer is a download by its headers, whatever is in it. */
function fetchIt(token: string): void {
  const link = document.createElement('a')
  link.href = `/d/${token}`
  link.download = ''
  link.click()
}

function Line({ read, on, cancel }: { read: () => Way; on: (l: () => void) => () => void; cancel: () => void }): ReactNode {
  const { text, at, save } = useSyncExternalStore(on, read)
  return (
    <div className="downline">
      <div>
        <Icon name="download" />
        <span className="what" title={text}>
          {text}
        </span>
        {at ? (
          // Every half second: for the eye alone.
          <span className="much" aria-hidden="true">
            {sizeWords(Math.min(at.sent, at.total))} of {sizeWords(at.total)}
          </span>
        ) : null}
        {save ? (
          <button type="button" className="al-primary al-small" onClick={save}>
            Save…
          </button>
        ) : null}
        <button type="button" className="al-ghost al-icon al-small" aria-label={`Cancel: ${text}`} title="Cancel" onClick={cancel}>
          <Icon name="close" />
        </button>
      </div>
      {at ? <progress max={Math.max(at.total, 1)} value={Math.min(at.sent, at.total)} aria-label={text} /> : null}
    </div>
  )
}
