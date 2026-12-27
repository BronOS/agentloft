// Files dropped on a terminal (docs/ux/screens/files.html). In the desktop app on this computer their own paths are typed at
// once, as a paste. Anywhere else they go up first, to a private folder of the daemon's, and it types their paths there: at
// once while the person is still at that terminal and typed nothing since, for an agent only at its empty prompt; else the
// person presses "Paste the path". Never an Enter.

import { bridge } from '@agentloft/sdk/bridge.ts'
import { DROP_FILES_MAX } from '@agentloft/sdk/protocol.gen.ts'
import { plainName, why } from '../context.ts'
import { sendAll, sizeOf } from '../files/send.ts'
import { endUpload, travel } from '../files/uploads.tsx'
import { AWAY, LOST } from '../files/words.ts'
import type { LiveClient, Session } from '../session/session.ts'
import { Icon } from '../ui/kit.tsx'
import { pin, toast } from '../ui/toast.tsx'
import { typed } from './quote.ts'
import type { Dropped } from './takesFiles.ts'

export interface On {
  terminal: number
  /** What its tab is called. */
  title: string
  /** The person is still at it: it is shown, and has the keys. */
  here: () => boolean
  /** Pastes into it, as the person would. */
  paste: (text: string) => void
  /** Gives it the keys. */
  focus: () => void
}

const failed = (words: string) => toast(words, { error: true })
/** All of them are up, and no path was typed: the person is told where they are, and can type it. */
const notTyped = (words: string, there: readonly string[]) =>
  toast(there.length === 1 ? `Its path was not typed: ${words}. The file is at ${typed(there).trimEnd()}` : `Their paths were not typed: ${words}. The files are at ${typed(there).trimEnd()}`, { error: true, ms: 20_000 })

export async function dropOn(session: Session, on: On, { files, folders }: Dropped): Promise<void> {
  // An older app has no such thing, and what is dragged out of a browser's page is no file on the disk: those go up too.
  const paths = files.map((f) => bridge?.pathOf?.(f) ?? '')
  // Each is a path that is typed there, wherever the file comes from.
  if (files.length > DROP_FILES_MAX) return failed(`Up to ${DROP_FILES_MAX} files are dropped on a terminal at once, and there are ${files.length.toLocaleString('en-US')}`)
  if (paths.every((p) => p !== '')) return on.paste(typed(paths))
  if (folders.size > 0) return failed('A folder cannot be dropped on a terminal here: its files are on another computer. Upload it into the project, or drop its files.')
  const client = session.client
  if (!client) return failed(AWAY)
  const what = files.length === 1 ? plainName(files[0]!.name) : `${files.length} files`
  const { terminal, title } = on
  const stop = new AbortController()
  const way = travel(session, client, `Uploading ${what} for ${title}`, () => stop.abort(), stop.signal)
  let upload: number | null = null
  /** The one of several that kept the others from it. */
  let of = ''
  const blame = (file: number, words: string) => {
    if (files.length > 1) of = `, because of ${plainName(files[file]?.name ?? '')}`
    throw new Error(words)
  }
  /** `discard`: no path was typed or told, so none of the files stays. */
  const end = async (discard: boolean) => {
    if (upload !== null) await endUpload(client, upload, discard)
    upload = null
  }
  try {
    const begun = await client.call('terminal.drop', { terminal, files: files.map((file) => ({ path: file.name, size: sizeOf(file) })) })
    upload = begun.upload
    const [no] = begun.refused
    // All or none: a line with a path missing would be read as the whole of it.
    if (no) blame(no.file, no.why)
    const total = files.reduce((sum, f) => sum + f.size, 0)
    way.go(0, total)
    const jobs = files.map((file, index) => ({ index, file, replace: false }))
    const { sent, over } = await sendAll(client, upload, jobs, way.signal, (n) => way.go(n, total))
    if (stop.signal.aborted) {
      await end(true)
      return toast('Upload cancelled')
    }
    if (over !== null) throw over
    const there: string[] = []
    // In the order they were dropped in, whichever was up first.
    for (const [index, how] of [...sent].toSorted(([a], [b]) => a - b)) {
      if ('path' in how) there.push(how.path)
      else blame(index, how.why)
    }
    if (way.lost()) {
      // The daemon keeps them only when all are there.
      if (there.length < files.length) throw new Error(LOST)
      return notTyped(LOST, there)
    }
    way.end()
    if (on.here() && (await type(client, terminal, upload, false, there))) return await end(false)
    if (session.client !== client) return notTyped(LOST, there)
    offer(session, client, on, what, there, async () => {
      await type(client, terminal, begun.upload, true, there)
      await end(false)
    }, () => void end(true))
  } catch (e) {
    await end(true)
    failed(`${what} did not go up${of}: ${way.lost() ? LOST : why(e)}`)
  } finally {
    way.end()
  }
}

/** Whether it is typed, or there is nothing more to do: the terminal may be gone, and then the person is told where the
 * files are. */
async function type(client: LiveClient, terminal: number, upload: number, clicked: boolean, there: readonly string[]): Promise<boolean> {
  try {
    return (await client.call('terminal.typeDrop', { terminal, upload, clicked })).typed
  } catch (e) {
    notTyped(why(e), there)
    return true
  }
}

/** The files are up, and it is for the person to say when their paths are typed. */
function offer(session: Session, client: LiveClient, on: On, what: string, there: readonly string[], paste: () => Promise<void>, drop: () => void): void {
  const close = () => {
    unpin()
    off()
  }
  const words = `${what} ${what.endsWith(' files') ? 'are' : 'is'} uploaded for ${on.title}`
  const unpin = pin(
    <div className="moveline">
      <div>
        <Icon name="upload" />
        <span className="what" title={words}>
          {words}
        </span>
        <button
          type="button"
          className="al-primary al-small"
          onClick={() => {
            close()
            on.focus()
            void paste()
          }}
        >
          Paste the path
        </button>
        <button
          type="button"
          className="al-ghost al-icon al-small"
          aria-label={`Do not paste: ${what}`}
          title="Do not paste it"
          onClick={() => {
            close()
            drop()
          }}
        >
          <Icon name="close" />
        </button>
      </div>
    </div>,
  )
  // The daemon forgets which files they were with the connection they came on, and keeps them.
  const off = session.onClient(() => {
    if (session.client === client) return
    close()
    notTyped(LOST, there)
  })
}
