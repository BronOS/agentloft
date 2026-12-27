// Files dropped on a terminal (docs/ux/screens/files.html). In the desktop app on this computer their own paths are typed at
// once, as a paste. Anywhere else they go up first, to a private folder of the daemon's, and it types their paths there: at
// once while the person is still at that terminal and typed nothing since, for an agent only at its empty prompt; else the
// person presses "Paste the path". Never an Enter.

import { bridge } from '@agentloft/sdk/bridge.ts'
import { UPLOAD_FILES_MAX } from '@agentloft/sdk/protocol.gen.ts'
import { plainName, why } from '../context.ts'
import { sendAll } from '../files/send.ts'
import { travel } from '../files/uploads.tsx'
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

export async function dropOn(session: Session, on: On, { files, folders }: Dropped): Promise<void> {
  // An older app has no such thing, and what is dragged out of a browser's page is no file on the disk: those go up too.
  const paths = files.map((f) => bridge?.pathOf?.(f) ?? '')
  if (paths.every((p) => p !== '')) return on.paste(typed(paths))
  if (folders.size > 0) return failed('A folder cannot be dropped on a terminal here: its files are on another computer. Upload it into the project, or drop its files.')
  if (files.length > UPLOAD_FILES_MAX) return failed(`Up to ${UPLOAD_FILES_MAX} files go up at once, and there are ${files.length}`)
  const client = session.client
  if (!client) return failed('agentloft is not connected')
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
  const end = async () => {
    if (upload !== null) await client.call('files.endUpload', { upload }).catch(() => {})
    upload = null
  }
  try {
    const begun = await client.call('terminal.drop', { terminal, files: files.map(({ name, size }) => ({ path: name, size })) })
    upload = begun.upload
    const [no] = begun.refused
    // All or none: a line with a path missing would be read as the whole of it.
    if (no) blame(no.file, no.why)
    const total = files.reduce((sum, f) => sum + f.size, 0)
    way.go(0, total)
    const jobs = files.map((file, index) => ({ index, file, replace: false }))
    const sent = await sendAll(client, upload, jobs, way.signal, (n) => way.go(n, total))
    if (way.lost()) throw new Error('the connection to agentloft ended')
    if (way.signal.aborted) {
      await end()
      return toast('Upload cancelled')
    }
    const there: string[] = []
    for (const [index, how] of sent) {
      if ('path' in how) there.push(how.path)
      else blame(index, how.why)
    }
    way.end()
    if (on.here() && (await type(client, terminal, upload, false, there))) return await end()
    offer(session, client, on, what, async () => {
      await type(client, terminal, begun.upload, true, there)
      await end()
    }, () => void end())
  } catch (e) {
    await end()
    failed(`${what} did not go up${of}: ${way.lost() ? 'the connection to agentloft ended' : why(e)}`)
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
    toast(`Its path was not typed: ${why(e)}. ${there.length === 1 ? 'The file is' : 'The files are'} at ${typed(there).trimEnd()}`, { error: true, ms: 20_000 })
    return true
  }
}

/** The files are up, and it is for the person to say when their paths are typed. */
function offer(session: Session, client: LiveClient, on: On, what: string, paste: () => Promise<void>, drop: () => void): void {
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
  // The daemon forgets which files they were with the connection they came on.
  const off = session.onClient(() => session.client !== client && close())
}
