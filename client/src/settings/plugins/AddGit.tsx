// Add a plugin from a git URL: the daemon fetches the tag and stages that commit, which is the pin. The address is the
// daemon's to check (it refuses what it will not fetch, in its own words); public repositories only.

import { useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Icon, Notice } from '../../ui/kit.tsx'
import type { PluginApi, Staged } from './shapes.ts'

export function AddGit({
  api,
  onStaged,
  onClose,
  url: url0 = '',
  tag: tag0 = '',
}: {
  api: PluginApi
  onStaged: (s: Staged) => void
  onClose: () => void
  url?: string
  tag?: string
}): ReactNode {
  const [url, setUrl] = useState(url0)
  const [tag, setTag] = useState(tag0)
  const [busy, setBusy] = useState(false)
  const [got, setGot] = useState<Staged | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fetchIt = async () => {
    setBusy(true)
    setError(null)
    setGot(null)
    try {
      setGot(await api.stage({ kind: 'git', url: url.trim(), tag: tag.trim() }))
    } catch (e) {
      setError(why(e))
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    if (got) void api.discard(got.stage).catch(() => {})
    onClose()
  }
  return (
    <Dialog
      open
      onClose={close}
      title="Add a plugin from git"
      width={520}
      foot={
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="button" className="al-primary" disabled={!got} onClick={() => got && onStaged(got)}>
            Next
          </button>
        </>
      }
    >
      <div className="git-fields">
        <div className="al-field">
          <label htmlFor="plugin-git-url">Repository</label>
          <input
            id="plugin-git-url"
            className="mono"
            value={url}
            placeholder="https://github.com/you/aloft-plugin"
            onChange={(e) => {
              setUrl(e.target.value)
              setGot(null)
            }}
          />
        </div>
        <div className="al-field">
          <label htmlFor="plugin-git-tag">Tag</label>
          <input
            id="plugin-git-tag"
            className="mono"
            value={tag}
            placeholder="v1.0.0"
            onChange={(e) => {
              setTag(e.target.value)
              setGot(null)
            }}
          />
        </div>
      </div>
      <span className="al-help">Public repositories only: agentloft fetches the tag and installs that commit.</span>
      <div>
        <button type="button" disabled={!url.trim() || !tag.trim() || busy} onClick={() => void fetchIt()}>
          <Icon name="download" />
          {busy ? 'Fetching the tag…' : 'Fetch'}
        </button>
      </div>
      <div aria-live="polite">
        {got && got.source.kind !== 'linked' ? (
          <>
            <dl className="fetched">
              <dt>Plugin</dt>
              <dd>{`${got.plugin.name} ${got.plugin.version}${got.plugin.author ? ` by ${got.plugin.author}` : ''}`}</dd>
              <dt>Tag</dt>
              <dd>
                <code>{got.source.tag}</code> is commit <code>{got.source.commit}</code>
              </dd>
            </dl>
            <p className="al-help">{`agentloft installs this commit. If ${got.source.tag} later points elsewhere, it keeps ${got.source.commit} and tells you.`}</p>
          </>
        ) : null}
        {error ? (
          <Notice tone="error" title="Can’t add this repository">
            {error}
          </Notice>
        ) : null}
      </div>
    </Dialog>
  )
}
