// Add a plugin from a folder on this computer: linked, read in place (for building one's own). The daemon reads the
// folder and stages it; the approval dialog follows. Only the trusted device offers it (the menu item says so).

import { bridge } from '@agentloft/sdk/bridge.ts'
import { useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Notice } from '../../ui/kit.tsx'
import type { PluginApi, Staged } from './shapes.ts'

export function AddFolder({
  api,
  onStaged,
  onClose,
  choose = bridge ? () => bridge!.chooseFolder('plugin') : null,
}: {
  api: PluginApi
  onStaged: (s: Staged) => void
  onClose: () => void
  /** The system's folder picker (the desktop app); a browser types the path. */
  choose?: (() => Promise<string | null>) | null
}): ReactNode {
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const read = async () => {
    setBusy(true)
    setError(null)
    try {
      onStaged(await api.link(path.trim()))
    } catch (e) {
      setError(why(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add a plugin from a folder"
      width={500}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-primary" disabled={!path.trim() || busy} onClick={() => void read()}>
            Read the folder
          </button>
        </>
      }
    >
      <div className="al-field">
        <label htmlFor="plugin-folder">Folder on this computer</label>
        <div className="pending">
          <input id="plugin-folder" className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="~/code/my-plugin" />
          {choose ? (
            <button type="button" onClick={() => void choose().then((p) => p && setPath(p), () => {})}>
              Choose…
            </button>
          ) : null}
        </div>
        <span className="al-help">The folder that holds plugin.json. For building your own plugin.</span>
      </div>
      <Notice tone="warn" title="It runs code from this folder as you">
        agentloft does not copy it: what you save there runs at the next restart. Add only a folder whose code you trust.
      </Notice>
      {error ? (
        <Notice tone="error" title="Can’t add this folder">
          {error}
        </Notice>
      ) : null}
    </Dialog>
  )
}
