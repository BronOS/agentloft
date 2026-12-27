// Downloads: the daemon gives a token on the socket, the browser fetches it as any download, and the daemon says on the
// socket how it goes, which a page cannot know by itself. One that takes a moment has a line among the toasts, with
// Cancel. Where the file is saved is the browser's business, so nothing here says it.

import { remoteWindow } from '@agentloft/sdk/bridge.ts'
import type { DownloadData } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore, type ReactNode } from 'react'
import { why } from '../context.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { Icon } from '../ui/kit.tsx'
import { pin, toast } from '../ui/toast.tsx'
import { parts, sizeWords } from './names.ts'
import './downloads.css'

/** One that is over sooner needs no words: the browser shows it itself. */
const SOON_MS = 600
/** The token is good for a minute, and a browser may ask the person first. */
const START_MS = 60_000
/** In a window of the app on another computer's daemon a download is taken only within 5 s of a press (the app's
 * `downloads.ts`), so for one that took longer to get ready the person presses once more. */
const PRESS_MS = 3000

interface Way {
  text: string
  /** Ready, and waits for this press. */
  save?: () => void
  /** `null`: not known yet. */
  at: DownloadData | null
}

/** Asks for the file, or the folder, at `path`, and resolves once it is over, in whatever way. */
export async function download(session: Session, project: string, path: string): Promise<void> {
  let name = parts(path).name
  let way: Way = { text: `Preparing ${name}`, at: null }
  const heard = new Set<() => void>()
  const go = (next: Way) => {
    way = next
    for (const l of heard) l()
  }
  const asked = performance.now()
  let cancelled = false
  let unpin: (() => void) | null = null
  let cancel: () => void = () => {
    cancelled = true
  }
  const show = () => {
    unpin ??= pin(<Line read={() => way} on={(l) => (heard.add(l), () => void heard.delete(l))} cancel={() => cancel()} />)
  }
  const soon = setTimeout(show, SOON_MS)
  try {
    const client = session.client
    if (!client) throw new Error('agentloft is not connected')
    const got = await client.call('files.download', { project, path })
    name = got.name
    const stop = () => {
      client.call('files.cancelDownload', { download: got.download }).catch(() => {})
    }
    if (cancelled) return stop()
    cancel = () => {
      cancelled = true
      stop()
    }
    if (remoteWindow && performance.now() - asked > PRESS_MS) {
      show()
      const ours = cancel
      let late: ReturnType<typeof setTimeout> | undefined
      await new Promise<void>((resolve, reject) => {
        go({ text: `${name} is ready`, at: null, save: resolve })
        cancel = () => {
          ours()
          resolve()
        }
        late = setTimeout(() => {
          stop()
          reject(new Error('it waited a minute for Save'))
        }, START_MS - 5000)
      }).finally(() => clearTimeout(late))
      if (cancelled) return
      cancel = ours
      go({ text: `Downloading ${name}`, at: null })
    }
    const end = await watched(session, client, got.download, () => fetchIt(got.token), (d) => go({ text: `Downloading ${name}`, at: d }))
    if (end.state === 'failed') throw new Error(end.error ?? 'it broke off')
    if (end.state === 'cancelled') {
      // Not by us: in the browser, or in the app's save dialog, where the person did it.
      if (cancelled) toast(`The download of ${name} is cancelled`)
    } else if (end.leftOut > 0) toast(`${name} is without ${end.leftOut === 1 ? 'one link or file' : `${end.leftOut} links or files`} that could not be put in`)
    // The line said that it runs, so it says that it ended too.
    else if (unpin) toast(`${name} is downloaded`)
  } catch (e) {
    toast(`${name} did not download: ${why(e)}`, { error: true })
  } finally {
    clearTimeout(soon)
    ;(unpin as (() => void) | null)?.()
  }
}

/** Starts it, and hears how it goes until it ends. A download ends with the connection it was asked on. */
function watched(session: Session, client: LiveClient, id: number, start: () => void, onWay: (d: DownloadData) => void): Promise<DownloadData> {
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => over(() => reject(new Error('the browser did not ask for it'))), START_MS)
    const offs = [
      client.on('files.download.progress', (d) => {
        if (d.download !== id) return
        clearTimeout(late)
        if (d.state === 'running') onWay(d)
        else over(() => resolve(d))
      }),
      session.onClient(() => {
        if (session.client !== client) over(() => reject(new Error('the connection to agentloft ended')))
      }),
    ]
    const over = (then: () => void) => {
      clearTimeout(late)
      for (const off of offs) off()
      then()
    }
    start()
  })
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
