// The window's top: the rail of open projects, the side panel with the tab list, and the bar above the terminal.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, useContext, useState } from 'react'
import { useApp, useHere, useWin } from '../context.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Icon } from '../ui/kit.tsx'
import { ContextMenu, type MenuAt } from '../ui/menu.tsx'
import { TabMenuItems } from './Centre.tsx'
import { projectColour } from './entries.ts'
import { OverlayMark } from './OverlayMark.tsx'
import { PlusMenu, ProjectButton, Rail, TabList } from './Side.tsx'

/** The side panel shown or hidden (⌘B), and on a narrow screen the drawer that holds it; both style the window. */
export interface SidePanel {
  left: boolean
  drawer: boolean
  setLeft(f: (left: boolean) => boolean): void
  setDrawer(f: (open: boolean) => boolean): void
}

export const SideContext = createContext<SidePanel | null>(null)

export function useSidePanel(): SidePanel {
  const [left, setLeft] = useState(true)
  const [drawer, setDrawer] = useState(false)
  return { left, drawer, setLeft, setDrawer }
}

function useSide(): SidePanel {
  const side = useContext(SideContext)
  if (!side) throw new Error('the bar outside the main window')
  return side
}

export function Bar() {
  const { model } = useApp()
  const { project, guest, actions, ask } = useWin()
  const { tab, fresh, pick } = useHere()
  const side = useSide()
  const tabs = project ? (model.tabs[project.id] ?? []) : []
  /** A title being renamed in its row. */
  const [editing, setEditing] = useState<number | null>(null)
  /** A tab's menu opened by a right click on its row. */
  const [menuFor, setMenuFor] = useState<{ tab: TabInfo; at: MenuAt } | null>(null)
  const watching = project && model.access ? model.access.guests.filter((g) => g.project === project.id && g.online) : []
  /** A rename in place ended: the keys go back to the terminal on screen, whichever tab was renamed. */
  const renamed = () => {
    setEditing(null)
    if (tab) focusTerminal(tab.terminal)
  }
  const close = (t: TabInfo) => actions.close([t.terminal])

  return (
    <>
      {guest ? null : <Rail current={project} onOpenFolder={() => ask({ kind: 'openProject' })} />}
      <aside className="side" aria-label="Tabs">
        {project ? (
          <>
            <div className="side-head">
              <ProjectButton project={project} onOpenFolder={() => ask({ kind: 'openProject' })} onShare={() => ask({ kind: 'share' })} />
            </div>
            {guest ? null : (
              <PlusMenu
                project={project}
                onOpen={(launch, title) => void actions.open(launch, title ? { title } : {})}
                onCommand={() => ask({ kind: 'command' })}
              />
            )}
            <div className="cap">
              <span>Tabs</span>
              <span className="n">{tabs.length}</span>
            </div>
            <TabList
              tabs={tabs}
              current={tab}
              fresh={fresh}
              onSelect={(t) => pick(project.id, t.terminal)}
              {...(guest
                ? {}
                : {
                    onClose: close,
                    editing,
                    onRename: (t: TabInfo) => setEditing(t.terminal),
                    onRenamed: renamed,
                    onMenu: (t: TabInfo, at: MenuAt) => setMenuFor({ tab: t, at }),
                  })}
            />
          </>
        ) : null}
      </aside>
      <header className="bar">
        <button type="button" className="tb icon drawerbtn" aria-label="Tabs" onClick={() => side.setDrawer((d) => !d)}>
          <Icon name="list" />
        </button>
        <div className="crumb">
          {project ? (
            <>
              <span className="pd" style={projectColour(project)} />
              <span className="crumb-p">{project.name}</span>
              {tab ? (
                <>
                  <Icon name="chevr" />
                  <b>{tab.title}</b>
                </>
              ) : null}
            </>
          ) : null}
        </div>
        {guest ? (
          <span className="al-chip" data-tone="accent" style={{ marginLeft: 8 }}>
            Guest · read only
          </span>
        ) : null}
        <span className="sp" />
        <OverlayMark />
        <button type="button" className="tb tabsbtn" onClick={() => ask({ kind: 'find' })}>
          <Icon name="list" />
          {tabs.length} tabs
        </button>
        <button type="button" className="tb wide-only" title="Search all tabs (⇧⌘A)" onClick={() => ask({ kind: 'find' })}>
          <Icon name="search" />
          Search tabs
          <kbd>⇧⌘A</kbd>
        </button>
        {guest || !project ? null : (
          <button type="button" className="tb wide-only" title={`Guests in ${project.name}`} onClick={() => ask({ kind: 'share' })}>
            {watching.length ? (
              <>
                <span className="who" aria-hidden="true">
                  {watching[0]!.name.slice(0, 1).toUpperCase()}
                </span>
                {watching.length === 1 ? `${watching[0]!.name} is watching` : `${watching.length} guests are watching`}
              </>
            ) : (
              <>
                <Icon name="users" />
                Share
              </>
            )}
          </button>
        )}
        <span className="tb-sep wide-only" />
        <button
          type="button"
          className="tb icon wide-only"
          aria-pressed={side.left}
          title="Tab list (⌘B)"
          aria-label="Tab list"
          onClick={() => side.setLeft((l) => !l)}
        >
          <Icon name="list" />
        </button>
      </header>
      {guest ? null : (
        <ContextMenu at={menuFor?.at ?? null} label={menuFor ? `${menuFor.tab.title} actions` : 'Tab actions'} onClose={() => setMenuFor(null)}>
          {menuFor ? (
            <TabMenuItems
              tab={menuFor.tab}
              onRename={() => ask({ kind: 'rename', item: { kind: 'terminal', terminal: menuFor.tab.terminal } })}
              onClose={() => close(menuFor.tab)}
            />
          ) : null}
        </ContextMenu>
      )}
    </>
  )
}
