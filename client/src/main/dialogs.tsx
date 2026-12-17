// The main window's dialogs: the tab finder, Open a project, Command…, and Rename.

import type { ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type FormEvent } from 'react'
import { useApp, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { KindMark } from '../ui/kit.tsx'
import { splitArgv } from './argv.ts'
import { projectColour } from './entries.ts'

export type Hit = { project: ProjectInfo; tab: TabInfo }

/** The tabs a query matches, by title, project name or command line. */
export function findTabs(hits: readonly Hit[], query: string): Hit[] {
  const q = query.trim().toLowerCase()
  return hits
    .filter(({ project, tab }) => !q || `${tab.title} ${project.name} ${tab.argv?.join(' ') ?? ''}`.toLowerCase().includes(q))
    .slice(0, 40)
}

export function Finder({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (h: Hit) => void }) {
  const { model, guest } = useApp()
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const listId = useId()
  // A guest's project is shown even when the host has closed it on the host's side: its shared tabs still run.
  const all = model.projects.filter((p) => p.open || guest).flatMap((project) => (model.tabs[project.id] ?? []).map((tab) => ({ project, tab })))
  const hits = findTabs(all, query)
  const index = Math.min(at, hits.length - 1)
  const pick = (h: Hit | undefined) => {
    if (!h) return
    onClose()
    onPick(h)
  }
  return (
    <Dialog
      open={open}
      onClose={() => {
        setQuery('')
        setAt(0)
        onClose()
      }}
      title="Search tabs"
      width={520}
    >
      <div className="finder">
        <input
          type="search"
          aria-label="Search tabs"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={hits[index] ? `${listId}-${index}` : undefined}
          placeholder="A tab’s title, project or command"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setAt(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setAt(Math.min(index + 1, hits.length - 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setAt(Math.max(index - 1, 0))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              pick(hits[index])
            }
          }}
        />
        {hits.length === 0 ? <p className="none">No tab matches.</p> : null}
        {/* The combobox pattern: the input keeps focus, the list is its popup (a <select> cannot show these rows). */}
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role */}
        <ul id={listId} role="listbox" aria-label="Tabs">
          {hits.map((h, i) => (
            <li key={`${h.project.id}/${h.tab.terminal}`} role="presentation">
              <button
                type="button"
                id={`${listId}-${i}`}
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an <option> lives only in a <select>
                role="option"
                aria-selected={i === index}
                tabIndex={-1}
                onClick={() => pick(h)}
              >
                <KindMark kind={h.tab.kind} />
                {h.tab.title}
                <span className="m">
                  <span className="pd" style={projectColour(h.project)} />
                  {h.project.name}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  )
}

export function OpenProject({
  open,
  onClose,
  onOpened,
  justOpened,
}: {
  open: boolean
  onClose: () => void
  onOpened: (p: ProjectInfo) => void
  justOpened: readonly string[]
}) {
  const { model, session } = useApp()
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
      // The daemon expands `~/`; a folder already added comes back as that project, reopened.
      const p = await session.call('project.add', { folder: folder.trim() })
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
        <label htmlFor={`${id}-in`}>Folder on this Mac</label>
        <input
          id={`${id}-in`}
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-h`}
        />
        <span className="al-help" id={`${id}-h`}>
          {error ?? (recent.length ? `Recent: ${recent.join(', ')}` : 'A folder path, such as ~/code/my-project.')}
        </span>
      </form>
    </Dialog>
  )
}

export function CommandDialog({
  open,
  onClose,
  onRun,
}: {
  open: boolean
  onClose: () => void
  onRun: (argv: string[]) => void
}) {
  const [line, setLine] = useState('')
  const id = useId()
  const split = splitArgv(line)
  const run = (e: FormEvent) => {
    e.preventDefault()
    if (!split.ok) return
    setLine('')
    onClose()
    onRun(split.argv)
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New tab: command"
      width={520}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={!split.ok}>
            Start
          </button>
        </>
      }
    >
      <form id={`${id}-f`} onSubmit={run} className="al-field">
        <label htmlFor={`${id}-in`}>Command</label>
        <input
          id={`${id}-in`}
          value={line}
          onChange={(e) => setLine(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          placeholder="pnpm dev"
          aria-describedby={`${id}-h`}
          style={{ fontFamily: 'var(--al-font-mono)' }}
        />
        <span className="al-help" id={`${id}-h`}>
          {line.trim() === ''
            ? 'Run directly, not through a shell: quotes group words, nothing is expanded.'
            : split.ok
              ? 'It starts as:'
              : split.error}
        </span>
        {split.ok ? (
          <div className="argv" aria-label="The command, word by word">
            {split.argv.map((w, i) => (
              <code key={i}>{w === '' ? '""' : w}</code>
            ))}
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}

export function RenameDialog({ tab, onClose }: { tab: TabInfo | null; onClose: () => void }) {
  const { session } = useApp()
  const [title, setTitle] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const value = title ?? tab?.title ?? ''
  const close = () => {
    setTitle(null)
    setError(null)
    onClose()
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!tab || value.trim() === '') return
    session
      .call('terminal.rename', { terminal: tab.terminal, title: value.trim() })
      .then(close)
      .catch((err: unknown) => setError(why(err)))
  }
  return (
    <Dialog
      open={tab !== null}
      onClose={close}
      title="Rename tab"
      width={420}
      foot={
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={value.trim() === ''}>
            Rename
          </button>
        </>
      }
    >
      <form id={`${id}-f`} onSubmit={submit} className="al-field">
        <label htmlFor={`${id}-in`}>Tab name</label>
        <input
          id={`${id}-in`}
          value={value}
          maxLength={200}
          onChange={(e) => setTitle(e.target.value)}
          aria-describedby={error ? `${id}-h` : undefined}
        />
        {error ? (
          <span className="al-help" id={`${id}-h`}>
            {error}
          </span>
        ) : null}
      </form>
    </Dialog>
  )
}

/** Asked before closing a command that is still running: closing ends it. */
export function CloseRunning({ tab, onCancel, onClose }: { tab: TabInfo | null; onCancel: () => void; onClose: (tab: TabInfo) => void }) {
  return (
    <Dialog
      open={tab !== null}
      onClose={onCancel}
      title={`Close ${tab?.title ?? 'tab'}?`}
      width={380}
      foot={
        <>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="al-primary al-danger" data-autofocus onClick={() => tab && onClose(tab)}>
            Close tab
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>It is still running. Closing the tab ends it.</p>
    </Dialog>
  )
}
