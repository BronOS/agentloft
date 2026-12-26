// The main window's dialogs: the tab finder, Open a project, Command…, Rename (a tab, a split or a group), and the
// question before a split or group closes.

import type { NodeId, ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { bridge } from '@agentloft/sdk/bridge.ts'
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useApp, useWin, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { label, mayRunUnseen, runningSomething, tabStatus } from './tabs.ts'
import { TabMarks } from './TabMarks.tsx'
import { splitArgv } from './argv.ts'
import { projectColour } from './entries.ts'
import './dialogs.css'
import { FolderField, type FolderList } from './FolderField.tsx'

export type Hit = { project: ProjectInfo; tab: TabInfo }

/** The tabs a query matches, by title, project name or command line. */
export function findTabs(hits: readonly Hit[], query: string): Hit[] {
  const q = query.trim().toLowerCase()
  return hits
    .filter(({ project, tab }) => !q || haystack(project, tab).toLowerCase().includes(q))
    .slice(0, 40)
}

/** What a search reads: the tab's title, project and command, and an agent's name and model. */
function haystack(project: ProjectInfo, tab: TabInfo): string {
  return [tab.title, project.name, tab.argv?.join(' '), tab.agent?.label, tab.agent?.model].filter(Boolean).join(' ')
}

/** One found tab: its marks as the tab row draws them, its title (and an agent's model), its project. */
export function FinderRow({ hit: h }: { hit: Hit }): ReactNode {
  return (
    <>
      <TabMarks tab={h.tab} />
      {h.tab.title}
      {h.tab.agent?.model ? <span className="model">{h.tab.agent.model}</span> : null}
      <span className="m">
        <span className="pd" style={projectColour(h.project)} />
        {h.project.name}
      </span>
    </>
  )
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
                <FinderRow hit={h} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  )
}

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
  const { actions } = useWin()
  return (
    <NameDialog
      open={tab !== null}
      title="Rename tab"
      field="Tab name"
      value={tab?.title ?? ''}
      onClose={onClose}
      onSave={(name) => tab && actions.rename({ kind: 'terminal', terminal: tab.terminal }, name)}
    />
  )
}

/** Renaming a split or a group: an empty name gives it back its members' names. */
export function RenameNode({ node, onClose }: { node: { id: NodeId; kind: 'split' | 'group'; name: string } | null; onClose: () => void }) {
  const { actions } = useWin()
  return (
    <NameDialog
      open={node !== null}
      title={`Rename ${node?.kind ?? 'group'}`}
      field="Name"
      value={node?.name ?? ''}
      empty
      onClose={onClose}
      onSave={(name) => node && actions.rename({ kind: 'node', node: node.id }, name)}
    />
  )
}

function NameDialog({
  open,
  title,
  field,
  value: start,
  empty = false,
  onClose,
  onSave,
}: {
  open: boolean
  title: string
  field: string
  value: string
  /** An empty name may be saved. */
  empty?: boolean
  onClose: () => void
  onSave: (name: string) => unknown
}) {
  const [typed, setTyped] = useState<string | null>(null)
  const id = useId()
  const value = typed ?? start
  const close = () => {
    setTyped(null)
    onClose()
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!empty && value.trim() === '') return
    void onSave(value.trim())
    close()
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      width={420}
      foot={
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={!empty && value.trim() === ''}>
            Rename
          </button>
        </>
      }
    >
      <form id={`${id}-f`} onSubmit={submit} className="al-field">
        <label htmlFor={`${id}-in`}>{field}</label>
        <input id={`${id}-in`} value={value} maxLength={200} onChange={(e) => setTyped(e.target.value)} />
      </form>
    </Dialog>
  )
}

/** What runs in front in each shell among `tabs`, asked when a close question names them: its program's name, or '' when
 * the system does not tell it. A shell at its prompt is not in it. */
export function useInShells(tabs: readonly TabInfo[]): ReadonlyMap<number, string> {
  const { session } = useApp()
  const key = tabs.filter(mayRunUnseen).map((t) => t.terminal).join(' ')
  const [found, setFound] = useState<{ key: string; in: ReadonlyMap<number, string> }>({ key: '', in: new Map() })
  useEffect(() => {
    if (!key) return
    let live = true
    void Promise.all(
      key.split(' ').map(async (t): Promise<[number, string][]> => {
        const f = await session.call('terminal.foreground', { terminal: Number(t) }).catch(() => null)
        return f?.running ? [[Number(t), f.program ?? '']] : []
      }),
    ).then((all) => live && setFound({ key, in: new Map(all.flat()) }))
    return () => {
      live = false
    }
  }, [key, session])
  return found.key === key ? found.in : new Map()
}

/** A busy tab in a question about several: a shell's with what runs in it. */
export const busyName = (t: TabInfo, inShells: ReadonlyMap<number, string>): string => {
  const program = inShells.get(t.terminal)
  return program ? `${label(t)} (${program})` : label(t)
}

/** The one question before a split or group closes: every tab in it named, the busy ones said so; all or none. */
export function CloseGroup({
  what,
  onCancel,
  onClose,
}: {
  what: { kind: 'split' | 'group'; name: string; tabs: TabInfo[] } | null
  onCancel: () => void
  onClose: (tabs: TabInfo[]) => void
}) {
  const tabs = what?.tabs ?? []
  const inShells = useInShells(tabs)
  const busy = tabs.filter((t) => (t.kind === 'command' && t.state.kind === 'running') || inShells.has(t.terminal))
  return (
    <Dialog
      open={what !== null}
      onClose={onCancel}
      title={what ? `Close the ${what.kind} “${what.name}” and its ${tabs.length} tabs?` : ''}
      width={440}
      foot={
        <>
          <button type="button" data-autofocus onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="al-danger" onClick={() => onClose(tabs)}>
            Close {tabs.length} tabs
          </button>
        </>
      }
    >
      <ul className="cdl">
        {tabs.map((t) => {
          const st = tabStatus(t)
          return (
            <li key={t.terminal}>
              <TabMarks tab={t} />
              {label(t)}
              <span className="m">{st?.label ?? (t.kind === 'command' ? 'running' : 'shell')}</span>
            </li>
          )
        })}
      </ul>
      {busy.length ? (
        <p className="cdw">
          ▲ {busy.map((t) => busyName(t, inShells)).join(', ')} {busy.length > 1 ? 'are' : 'is'} still running; closing stops {busy.length > 1 ? 'them' : 'it'}.
        </p>
      ) : null}
    </Dialog>
  )
}

/** What the question before closing one tab names: its title, its row (marks, name, status) and, when it is running
 * something, what closing stops. */
export interface CloseOne {
  title: string
  row: ReactNode
  stops: string | null
}

/** The row and words for a terminal tab; `inShell`: what runs in a shell's, '' when it has no name. */
export function closeOneTab(tab: TabInfo, inShell?: string): CloseOne {
  const st = tabStatus(tab)
  const stops = runningSomething(tab) ? `${label(tab)} is` : inShell !== undefined ? `${inShell || 'Something'} in ${label(tab)} is` : null
  return {
    title: tab.title,
    row: (
      <>
        <TabMarks tab={tab} />
        {label(tab)}
        <span className="m">{st?.label ?? (tab.kind === 'command' ? 'running' : 'shell')}</span>
      </>
    ),
    stops: stops && `▲ ${stops} still running; closing stops it.`,
  }
}

/** Asked before closing one tab (a terminal or a plugin's view), as its project or the setting says: the tab named,
 * what closing stops when it is running something, and a way not to be asked again in this project. Cancel is the
 * safe answer and has the keys. */
export function CloseTab({ what, onCancel, onClose }: { what: CloseOne | null; onCancel: () => void; onClose: (neverAgain: boolean) => void }) {
  const [never, setNever] = useState(false)
  const id = useId()
  const cancel = () => {
    setNever(false)
    onCancel()
  }
  return (
    <Dialog
      open={what !== null}
      onClose={cancel}
      title={`Close ${what?.title ?? 'tab'}?`}
      width={420}
      foot={
        <>
          <button type="button" data-autofocus onClick={cancel}>
            Cancel
          </button>
          <button
            type="button"
            className="al-danger"
            onClick={() => {
              setNever(false)
              onClose(never)
            }}
          >
            Close tab
          </button>
        </>
      }
    >
      {what ? (
        <>
          <ul className="cdl">
            <li>{what.row}</li>
          </ul>
          {what.stops ? <p className="cdw">{what.stops}</p> : null}
          <label className="cdq" htmlFor={`${id}-never`}>
            <input id={`${id}-never`} type="checkbox" checked={never} onChange={(e) => setNever(e.target.checked)} />
            Don’t ask again in this project
          </label>
        </>
      ) : null}
    </Dialog>
  )
}
