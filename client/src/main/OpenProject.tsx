// "Open a project": the folder, typed with its completions or chosen. Fetched when it is first asked for.

import type { ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { bridge } from '@agentloft/sdk/bridge.ts'
import { useId, useMemo, useState, type FormEvent } from 'react'
import { useApp, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { FolderField, type FolderList } from './FolderField.tsx'

/** `~/code/` as `~/code`; `/` and `~/` stay. */
export function withoutLastSlash(folder: string): string {
  const t = folder.replace(/\/+$/, '')
  return t === '' ? '/' : t === '~' ? '~/' : t
}

export function OpenProject({
  open,
  onClose,
  onOpened,
  justOpened,
  choose = bridge ? () => bridge!.chooseFolder('project') : null,
  list,
}: {
  open: boolean
  onClose: () => void
  onOpened: (p: ProjectInfo) => void
  justOpened: readonly string[]
  /** The system's folder picker (the desktop app); a browser types the path. */
  choose?: (() => Promise<string | null>) | null
  /** The folders under a typed path; the daemon's `folders.list` unless given. */
  list?: ((path: string) => Promise<FolderList>) | null
}) {
  const { model, session } = useApp()
  // One function for the session: the field asks again whenever it changes.
  const fromDaemon = useMemo(() => (path: string) => session.call('folders.list', { path }), [session])
  const [folder, setFolder] = useState('~/')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const id = useId()
  const recent = [...new Set([...justOpened, ...model.recent])].slice(0, 5)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      // The daemon expands `~/`; a folder already added comes back as that project, reopened. A folder taken from the
      // completions ends in a slash: the project is the folder, not a second one of the same name.
      const p = await session.call('project.add', { folder: withoutLastSlash(folder.trim()) })
      setFolder('~/')
      onClose()
      onOpened(p)
    } catch (err) {
      setError(why(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onClose={() => {
        setError(null)
        onClose()
      }}
      title="Open a project"
      width={460}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={busy || folder.trim() === ''}>
            Open
          </button>
        </>
      }
    >
      <form id={`${id}-f`} onSubmit={(e) => void submit(e)} className="al-field">
        <label htmlFor={`${id}-in`}>Folder on this computer</label>
        <div className="pathpick">
          <FolderField
            id={`${id}-in`}
            value={folder}
            onChange={setFolder}
            list={list === undefined ? fromDaemon : list}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-h`}
          />
          {choose ? (
            <button type="button" onClick={() => void choose().then((p) => p && setFolder(p), () => {})}>
              Choose…
            </button>
          ) : null}
        </div>
        <span className="al-help" id={`${id}-h`}>
          {error ?? (recent.length ? `Recent: ${recent.join(', ')}` : 'A folder path, such as ~/code/my-project.')}
        </span>
      </form>
    </Dialog>
  )
}
