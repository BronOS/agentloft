// Uninstall: the plugin stops and its views close; its data and sign-ins stay unless the box is ticked.

import { useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Notice } from '../../ui/kit.tsx'
import type { PluginApi, PluginInfo } from './shapes.ts'

/** A size in the words people use. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

export function Uninstall({ plugin: p, api, onDone, onClose }: { plugin: PluginInfo; api: PluginApi; onDone: (deleted: boolean) => void; onClose: () => void }): ReactNode {
  const [del, setDel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const kept = p.data
    ? [p.data.secrets ? `${p.data.secrets} sign-in${p.data.secrets === 1 ? '' : 's'}` : null, p.data.bytes ? `${size(p.data.bytes)} of data` : null].filter(Boolean).join(' and ')
    : ''
  const go = async () => {
    setBusy(true)
    try {
      await api.uninstall(p.id, del)
      onDone(del)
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
      title={`Uninstall ${p.name}?`}
      width={460}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-danger al-primary" disabled={busy} onClick={() => void go()}>
            Uninstall
          </button>
        </>
      }
    >
      <p>{`${p.name} stops and its views close. Its settings, where it is on and what you approved go with it.`}</p>
      <div className="check">
        <input id="uninstall-data" type="checkbox" checked={del} onChange={(e) => setDel(e.target.checked)} aria-describedby="uninstall-kept" />
        <div>
          <label htmlFor="uninstall-data">Also delete its data and sign-ins</label>
          <span id="uninstall-kept" className="al-help">
            {kept ? `Otherwise kept: ${kept}. Installing ${p.name} again finds them.` : `Otherwise kept, and found again if you install ${p.name} later.`}
          </span>
        </div>
      </div>
      {error ? (
        <Notice tone="error" title="Not uninstalled">
          {error}
        </Notice>
      ) : null}
    </Dialog>
  )
}
