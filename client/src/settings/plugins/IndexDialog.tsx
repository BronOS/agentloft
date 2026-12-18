// The plugin index's address (Settings › Plugins › Discover, Change…): a public git repository whose index Discover
// lists. Installing still reads each plugin's own manifest and asks.

import { useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Notice } from '../../ui/kit.tsx'
import type { PluginApi } from './shapes.ts'

export function IndexDialog({ api, current, onDone, onClose }: { api: PluginApi; current: string; onDone: () => void; onClose: () => void }): ReactNode {
  const [url, setUrl] = useState(current)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const use = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.setIndex(url.trim())
      onDone()
    } catch (e) {
      setError(why(e))
      setBusy(false)
    }
  }
  const changed = url.trim() !== '' && url.trim() !== current
  return (
    <Dialog
      open
      onClose={onClose}
      title="Plugin index"
      width={480}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-primary" disabled={!changed || busy} onClick={() => void use()}>
            Use this index
          </button>
        </>
      }
    >
      <div className="al-field">
        <label htmlFor="plugin-index-url">Git repository</label>
        <input
          id="plugin-index-url"
          className="mono"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && changed && !busy && void use()}
        />
        <span className="al-help">Discover lists what this repository’s index names. Installing still reads each plugin’s own manifest and asks you.</span>
      </div>
      {error ? (
        <Notice tone="error" title="Not changed">
          {error}
        </Notice>
      ) : null}
    </Dialog>
  )
}
