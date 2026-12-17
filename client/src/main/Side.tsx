// The rail of open projects, and the side panel: the project button and its menu, the + menu, the tab list.

import type { Launch, MenuEntry, ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { CSSProperties } from 'react'
import { useApp, why } from '../context.ts'
import { navigate } from '../router.ts'
import { Icon, KindMark, Status } from '../ui/kit.tsx'
import { Menu, MenuItem, menuAt, type MenuAt } from '../ui/menu.tsx'
import { toast } from '../ui/toast.tsx'
import { TitleEditor } from './rename.tsx'
import { initials, openProjects, shortPath, tabStatus } from './tabs.ts'
import { commandLine } from './argv.ts'

export const projectColour = (p: ProjectInfo) => ({ '--c': `var(--al-project-${p.color})` }) as CSSProperties

export function Rail({ current, onOpenFolder }: { current: ProjectInfo | null; onOpenFolder: () => void }) {
  const { model } = useApp()
  return (
    <nav className="rail" aria-label="Open projects">
      {openProjects(model).map((p) => (
        <button
          key={p.id}
          type="button"
          className="av"
          style={projectColour(p)}
          aria-current={p.id === current?.id ? 'true' : undefined}
          title={p.name}
          onClick={() => navigate({ page: 'main', project: p.id })}
        >
          {/* The name is what a screen reader says; the initials are only its picture. */}
          <span aria-hidden="true">{initials(p.name)}</span>
          <span className="al-sr">{p.name}</span>
        </button>
      ))}
      <button type="button" className="rbtn" title="Open a project…" aria-label="Open a project" onClick={onOpenFolder}>
        <Icon name="plus" />
      </button>
      <span className="sp" />
      <button
        type="button"
        className="rbtn"
        title="Settings (⌘,)"
        aria-label="Settings"
        onClick={() => navigate({ page: 'settings' })}
      >
        <Icon name="gear" />
      </button>
    </nav>
  )
}

export function ProjectButton({
  project,
  onOpenFolder,
  onShare,
}: {
  project: ProjectInfo
  onOpenFolder: () => void
  onShare: () => void
}) {
  const { model, session, guest } = useApp()
  const label = (
    <>
      <span className="pd" style={projectColour(project)} />
      <span className="name">{project.name}</span>
      {guest ? null : <Icon name="chev" />}
      <span className="path">{guest ? 'shared by the host' : shortPath(project.folder)}</span>
    </>
  )
  if (guest)
    return (
      <button type="button" className="proj-btn" disabled>
        {label}
      </button>
    )
  const others = openProjects(model)
  return (
    <Menu
      label="Projects"
      className="proj-menu"
      trigger={(t) => (
        <button type="button" className="proj-btn" {...t}>
          {label}
        </button>
      )}
    >
      <div className="al-menu-cap">Projects</div>
      {others.flatMap((p) => {
        const tabs = model.tabs[p.id] ?? []
        const row = (
          <MenuItem
            key={p.id}
            role="menuitemradio"
            aria-checked={p.id === project.id}
            onSelect={() => navigate({ page: 'main', project: p.id })}
          >
            <span className="pd" style={projectColour(p)} />
            <span className="al-lbl">{p.name}</span>
            <span className="al-hint">
              {tabs.length} tab{tabs.length === 1 ? '' : 's'}
            </span>
          </MenuItem>
        )
        if (p.id === project.id) return [row]
        // The other projects' tabs, so any tab is one click away.
        return [
          row,
          ...tabs.slice(0, 4).map((t) => (
            <MenuItem
              key={`${p.id}/${t.terminal}`}
              className="sub"
              onSelect={() => navigate({ page: 'main', project: p.id, terminal: t.terminal })}
            >
              <KindMark kind={t.kind} />
              <span className="al-lbl">{t.title}</span>
            </MenuItem>
          )),
          ...(tabs.length > 4
            ? [
                <MenuItem key={`${p.id}/more`} className="sub" onSelect={() => navigate({ page: 'main', project: p.id })}>
                  <span className="al-lbl al-subtle">{tabs.length - 4} more…</span>
                </MenuItem>,
              ]
            : []),
        ]
      })}
      <hr />
      <MenuItem onSelect={onOpenFolder}>
        <Icon name="folder" />
        <span className="al-lbl">Open a folder…</span>
      </MenuItem>
      <hr />
      <MenuItem onSelect={onShare}>
        <Icon name="users" />
        <span className="al-lbl">Share {project.name}…</span>
      </MenuItem>
      <MenuItem onSelect={() => navigate({ page: 'settings', section: 'projects' })}>
        <Icon name="palette" />
        <span className="al-lbl">Colour…</span>
      </MenuItem>
      <hr />
      <MenuItem
        danger
        onSelect={() =>
          void session
            .call('project.update', { project: project.id, open: false })
            .then(() => {
              toast(`${project.name} closed: its terminals keep running`)
              navigate({ page: 'main' })
            })
            .catch((e: unknown) => toast(why(e), { error: true }))
        }
      >
        <Icon name="close" />
        <span className="al-lbl">Close project</span>
        <span className="al-hint">terminals keep running</span>
      </MenuItem>
    </Menu>
  )
}

export function entriesFor(menu: readonly MenuEntry[], project: string): MenuEntry[] {
  return menu.filter((e) => e.scope === 'all' || e.scope.project === project)
}

export function launchHint(l: Launch): string {
  if (l.kind === 'agent') return l.agent
  return l.kind === 'shell' ? 'login shell' : commandLine(l.argv)
}

export function PlusMenu({
  project,
  onOpen,
  onCommand,
}: {
  project: ProjectInfo
  onOpen: (launch: Launch, title?: string) => void
  onCommand: () => void
}) {
  const { model } = useApp()
  const entries = entriesFor(model.settings?.newTabMenu ?? [], project.id)
  const defaultId = model.settings?.newTabDefault
  return (
    <Menu
      label="New tab"
      trigger={(t) => (
        <button type="button" className="newtab" {...t}>
          <Icon name="plus" />
          New tab
        </button>
      )}
    >
      <div className="al-menu-cap">Terminal</div>
      {entries.map((e) => (
        <MenuItem key={e.id} onSelect={() => onOpen(e.launch, e.launch.kind === 'shell' ? undefined : e.label)}>
          <KindMark kind={e.launch.kind === 'shell' ? 'shell' : 'command'} />
          <span className="al-lbl">{e.label}</span>
          <span className="al-hint">{launchHint(e.launch)}</span>
          {e.id === defaultId ? <span className="al-key">default</span> : null}
        </MenuItem>
      ))}
      <MenuItem onSelect={onCommand}>
        <Icon name="term" />
        <span className="al-lbl">Command…</span>
      </MenuItem>
      <hr />
      <MenuItem onSelect={() => navigate({ page: 'settings', section: 'new-tab' })}>
        <Icon name="pen" />
        <span className="al-lbl">Edit this menu…</span>
      </MenuItem>
    </Menu>
  )
}

export function TabList({
  tabs,
  current,
  fresh,
  onSelect,
  onClose,
  editing = null,
  onRename,
  onRenamed,
  onMenu,
}: {
  tabs: readonly TabInfo[]
  current: TabInfo | null
  fresh: number | null
  onSelect: (t: TabInfo) => void
  /** Closes a tab (its x, or a middle click on the row); absent for a guest, who cannot. */
  onClose?: (t: TabInfo) => void
  /** The tab whose title is being renamed in its row. */
  editing?: number | null
  /** Starts renaming a tab in its row (a double click); absent for a guest. */
  onRename?: (t: TabInfo) => void
  /** The rename in the row ended, saved or not. */
  onRenamed?: (t: TabInfo) => void
  /** Opens the tab's menu at a place (a right click, or the menu key); absent for a guest. */
  onMenu?: (t: TabInfo, at: MenuAt) => void
}) {
  return (
    <ul className="tabs" aria-label="Tabs">
      {tabs.length === 0 ? <li className="empty">No tabs yet</li> : null}
      {tabs.map((t) => {
        const st = tabStatus(t)
        if (t.terminal === editing)
          return (
            <li key={t.terminal} className="vt-row">
              <div className="vt editing" aria-current={t.terminal === current?.terminal ? 'true' : undefined}>
                {st ? <Status st={st.st} label={st.label} /> : null}
                <KindMark kind={t.kind} />
                <TitleEditor tab={t} onDone={() => onRenamed?.(t)} />
              </div>
            </li>
          )
        return (
          <li key={t.terminal} className="vt-row">
            <button
              type="button"
              className={`vt${t.terminal === fresh ? ' new' : ''}`}
              aria-current={t.terminal === current?.terminal ? 'true' : undefined}
              data-terminal={t.terminal}
              onClick={() => onSelect(t)}
              onDoubleClick={onRename ? () => onRename(t) : undefined}
              onContextMenu={
                onMenu
                  ? (e) => {
                      e.preventDefault()
                      onMenu(t, menuAt(e))
                    }
                  : undefined
              }
              // A middle click closes the tab, as in a browser; its press would otherwise start autoscroll.
              onMouseDown={onClose ? (e) => e.button === 1 && e.preventDefault() : undefined}
              onAuxClick={
                onClose
                  ? (e) => {
                      if (e.button !== 1) return
                      e.preventDefault()
                      onClose(t)
                    }
                  : undefined
              }
            >
              {st ? <Status st={st.st} label={st.label} /> : null}
              <KindMark kind={t.kind} />
              <span className="lbl">{t.title}</span>
            </button>
            {onClose ? (
              <button type="button" className="vt-x al-ghost al-icon al-small" aria-label={`Close ${t.title}`} title="Close tab" onClick={() => onClose(t)}>
                <Icon name="close" />
              </button>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
