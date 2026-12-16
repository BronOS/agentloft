// The main window: the rail, the side panel, the bar, and the centre card with the shown tab's terminal. The guest
// view is the same window with less: no rail, no + menu, no settings, the project button disabled.

import type { Launch, ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { navigate } from '../router.ts'
import { InviteDialog } from '../settings/InviteDialog.tsx'
import { focusTerminal, openedHere, TerminalView, viewportHint } from '../terminal/TerminalView.tsx'
import { Icon, KindMark, Notice, SecondsUntil, Status } from '../ui/kit.tsx'
import { ContextMenu, Menu, MenuItem, type MenuAt } from '../ui/menu.tsx'
import { toast, Toasts } from '../ui/toast.tsx'
import { CloseRunning, CommandDialog, Finder, OpenProject, RenameDialog, type Hit } from './dialogs.tsx'
import { TitleEditor } from './rename.tsx'
import { PlusMenu, ProjectButton, projectColour, Rail, TabList } from './Side.tsx'
import { guestSelection, programName, selection, tabStatus } from './tabs.ts'
import { commandLine } from './argv.ts'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export function Main({ route }: { route: { project?: string; terminal?: number } }) {
  const app = useApp()
  const { session, model, guest, look } = app
  const view = useSyncExternalStore(session.subscribe, session.getView)
  // A guest sees the one project shared with it, whether or not the host has it open.
  const { project, tab } = guest ? guestSelection(model, route.terminal) : selection(model, route)
  const tabs = project ? (model.tabs[project.id] ?? []) : []
  const [left, setLeft] = useState(true)
  const [drawer, setDrawer] = useState(false)
  const [finder, setFinder] = useState(false)
  const [opening, setOpening] = useState(false)
  const [command, setCommand] = useState(false)
  const [renaming, setRenaming] = useState<TabInfo | null>(null)
  /** A title being renamed in place: in the tab list or in the terminal's header. */
  const [editing, setEditing] = useState<{ terminal: number; in: 'list' | 'head' } | null>(null)
  /** A tab's menu opened by a right click on its row. */
  const [menuFor, setMenuFor] = useState<{ tab: TabInfo; at: MenuAt } | null>(null)
  const [sharing, setSharing] = useState(false)
  const [fresh, setFresh] = useState<number | null>(null)
  const [justOpened, setJustOpened] = useState<string[]>([])

  const go = (p: string | undefined, terminal?: number) => {
    setDrawer(false)
    navigate(guest ? { page: 'guest', ...(terminal === undefined ? {} : { terminal }) } : { page: 'main', ...(p ? { project: p } : {}), ...(terminal === undefined ? {} : { terminal }) })
  }

  /** A tab this page just opened and switched to, and the tab the person was on: if the new tab closes by itself
   * before the person goes anywhere else (a command that exits at once), the view goes back there. */
  const cameFrom = useRef<{ opened: number; from: number } | null>(null)

  const openTab = (launch: Launch, title?: string) => {
    if (!project) return
    const from = tab?.terminal
    session
      .call('terminal.open', { project: project.id, launch, ...(title ? { title } : {}), cols: viewportHint.cols, rows: viewportHint.rows })
      .then(({ terminal }) => {
        openedHere.add(terminal)
        setFresh(terminal)
        if (model.settings?.switchToOpened ?? true) {
          cameFrom.current = from === undefined ? null : { opened: terminal, from }
          go(project.id, terminal)
          focusTerminal(terminal)
        }
      })
      .catch((e: unknown) => toast(`The tab did not open: ${why(e)}`, { error: true }))
  }

  /** A tab picked by a person (the tab list, the finder): shown, with the keys going to it. */
  const pick = (projectId: string, terminal: number) => {
    cameFrom.current = null
    go(projectId, terminal)
    focusTerminal(terminal)
  }

  const [confirming, setConfirming] = useState<TabInfo | null>(null)
  /** Closes a tab; when it was the one shown, the next tab below (else above) is shown and takes the keys. */
  const closeNow = (t: TabInfo) => {
    const list = model.tabs[t.project] ?? []
    const at = list.findIndex((x) => x.terminal === t.terminal)
    const next = list[at + 1] ?? list[at - 1]
    const shown = tab?.terminal
    session
      .call('terminal.close', { terminal: t.terminal })
      .then(() => {
        if (t.terminal !== shown) {
          if (shown !== undefined) focusTerminal(shown)
        } else if (next) pick(t.project, next.terminal)
        else go(t.project)
      })
      .catch((e: unknown) => toast(`The tab did not close: ${why(e)}`, { error: true }))
  }
  /** A command still running asks first; a shell, or a program that has ended, closes at once. */
  /** A rename in place ended: the keys go back to the terminal on screen, whichever tab was renamed. */
  const renamed = () => {
    setEditing(null)
    if (tab) focusTerminal(tab.terminal)
  }
  const closeTab = (t: TabInfo) => (t.kind === 'command' && t.state.kind === 'running' ? setConfirming(t) : closeNow(t))

  // The tab on screen went away without a close from here (its program exited and the tab closes then, or another
  // window closed it): the next tab below, else above, is shown, with the keys going to it, as after a close here.
  const before = useRef({ project: project?.id, tabs, shown: tab?.terminal })
  useEffect(() => {
    const { project: then, tabs: was, shown } = before.current
    before.current = { project: project?.id, tabs, shown: tab?.terminal }
    // The person moved on from the tab just opened: its closing no longer means going back.
    if (cameFrom.current && tab && tab.terminal !== cameFrom.current.opened && shown === cameFrom.current.opened && tabs.some((t) => t.terminal === shown))
      cameFrom.current = null
    if (project && then === project.id && shown !== undefined && !tabs.some((t) => t.terminal === shown)) {
      const at = was.findIndex((t) => t.terminal === shown)
      const still = (t: TabInfo) => tabs.some((x) => x.terminal === t.terminal)
      const back = cameFrom.current?.opened === shown ? tabs.find((t) => t.terminal === cameFrom.current?.from) : undefined
      const next = back ?? was.slice(at + 1).find(still) ?? was.slice(0, Math.max(at, 0)).toReversed().find(still)
      if (next) pick(project.id, next.terminal)
    }
  })

  const step = (by: number) => {
    if (!tabs.length) return
    const at = tabs.findIndex((t) => t.terminal === tab?.terminal)
    const next = tabs[(at + by + tabs.length) % tabs.length]!
    go(project?.id, next.terminal)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cmd = isMac ? e.metaKey : e.ctrlKey
      if (document.querySelector('dialog[open]')) return
      const key = e.key.toLowerCase()
      if (cmd && e.shiftKey && key === 'a') {
        e.preventDefault()
        setFinder(true)
      } else if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        step(e.shiftKey ? -1 : 1)
      } else if (guest) {
        // A guest gets only the finder and ⌃Tab.
      } else if (cmd && !e.shiftKey && key === 'b') {
        e.preventDefault()
        setLeft((l) => !l)
      } else if (cmd && e.key === ',') {
        e.preventDefault()
        navigate({ page: 'settings' })
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  useEffect(() => {
    document.title = project ? `${tab ? `${tab.title} — ` : ''}${project.name}${guest ? ' (guest)' : ''} — agentloft` : 'agentloft'
  }, [project, tab, guest])

  const watching = project && model.access ? model.access.guests.filter((g) => g.project === project.id && g.online) : []
  const st = tab ? tabStatus(tab) : null

  return (
    <div
      className={`window${drawer ? ' drawer-open' : ''}`}
      data-left={left ? 'open' : 'closed'}
      data-guest={guest ? '' : undefined}
    >
      {guest ? null : <Rail current={project} onOpenFolder={() => setOpening(true)} />}
      <aside className="side" aria-label="Tabs">
        {project ? (
          <>
            <div className="side-head">
              <ProjectButton project={project} onOpenFolder={() => setOpening(true)} onShare={() => setSharing(true)} />
            </div>
            {guest ? null : <PlusMenu project={project} onOpen={openTab} onCommand={() => setCommand(true)} />}
            <div className="cap">
              <span>Tabs</span>
              <span className="n">{tabs.length}</span>
            </div>
            <TabList tabs={tabs} current={tab} fresh={fresh} onSelect={(t) => pick(project.id, t.terminal)}
              {...(guest
                ? {}
                : {
                    onClose: closeTab,
                    editing: editing?.in === 'list' ? editing.terminal : null,
                    onRename: (t: TabInfo) => setEditing({ terminal: t.terminal, in: 'list' }),
                    onRenamed: renamed,
                    onMenu: (t: TabInfo, at: MenuAt) => setMenuFor({ tab: t, at }),
                  })}
            />
          </>
        ) : null}
      </aside>
      <header className="bar">
        <button type="button" className="tb icon drawerbtn" aria-label="Tabs" onClick={() => setDrawer((d) => !d)}>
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
        <button type="button" className="tb tabsbtn" onClick={() => setFinder(true)}>
          <Icon name="list" />
          {tabs.length} tabs
        </button>
        <button type="button" className="tb wide-only" title="Search all tabs (⇧⌘A)" onClick={() => setFinder(true)}>
          <Icon name="search" />
          Search tabs
          <kbd>⇧⌘A</kbd>
        </button>
        {guest || !project ? null : (
          <button type="button" className="tb wide-only" title={`Guests in ${project.name}`} onClick={() => setSharing(true)}>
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
          aria-pressed={left}
          title="Tab list (⌘B)"
          aria-label="Tab list"
          onClick={() => setLeft((l) => !l)}
        >
          <Icon name="list" />
        </button>
      </header>
      <main className="card centre" aria-label={tab ? tab.title : 'Terminal'}>
        {view.status.kind === 'reconnecting' ? (
          <div className="reconnecting">
            <Notice
              tone="warn"
              title="Reconnecting to agentloft…"
              actions={[{ label: 'Try now', primary: true, onClick: () => session.retryNow() }]}
            >
              {guest ? '' : 'Typing is paused until it is back: keys typed now are not sent. '}The next try is in{' '}
              <SecondsUntil key={view.status.at} at={view.status.at} /> s.
            </Notice>
          </div>
        ) : null}
        {!project ? (
          <div className="al-empty">
            <b>No project open</b>
            <span>{guest ? 'Nothing is shared with you right now.' : 'Open a folder to start.'}</span>
            {guest ? null : (
              <button type="button" className="al-primary" onClick={() => setOpening(true)}>
                Open a project
              </button>
            )}
          </div>
        ) : !tab ? (
          <div className="al-empty">
            <b>No tabs in this project</b>
            <span>{guest ? 'The host has not shared a tab yet.' : 'Start a shell or a command.'}</span>
            {guest ? null : (
              <button type="button" className="al-primary" onClick={() => openTab({ kind: 'shell' })}>
                New shell
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="ch">
              {st ? <Status st={st.st} label={st.label} /> : null}
              <KindMark kind={tab.kind} />
              {editing?.in === 'head' && editing.terminal === tab.terminal ? (
                <TitleEditor tab={tab} onDone={renamed} />
              ) : (
                <span className="title" onDoubleClick={guest ? undefined : () => setEditing({ terminal: tab.terminal, in: 'head' })}>
                  {tab.title}
                </span>
              )}
              <span className="meta">{tab.argv ? commandLine(tab.argv) : tab.kind}</span>
              <span className="sp" />
              {guest ? null : <TabActions tab={tab} onRename={() => setRenaming(tab)} onClose={() => closeTab(tab)} />}
            </div>
          </>
        )}
        <TerminalViewSlot hidden={!tab}>
          <TerminalView
            session={session}
            tab={tab}
            owner={!guest}
            look={look}
            settings={model.settings}
            folder={project?.folder ?? null}
            {...(guest ? {} : { onClose: closeTab })}
          />
        </TerminalViewSlot>
      </main>
      <Finder
        open={finder}
        onClose={() => setFinder(false)}
        onPick={(h: Hit) => pick(h.project.id, h.tab.terminal)}
      />
      {guest ? null : (
        <>
          <OpenProject
            open={opening}
            onClose={() => setOpening(false)}
            justOpened={justOpened}
            onOpened={(p: ProjectInfo) => {
              if (p.folder) setJustOpened((j) => [p.folder!, ...j.filter((f) => f !== p.folder)])
              go(p.id)
            }}
          />
          <CommandDialog open={command} onClose={() => setCommand(false)} onRun={(argv) => openTab({ kind: 'command', argv }, programName(argv))} />
          <RenameDialog
            tab={renaming}
            onClose={() => {
              // The dialog gives focus back to what opened it (a tab's row or its … button); the keys belong in the
              // terminal, as after a rename in place.
              setRenaming(null)
              if (tab) focusTerminal(tab.terminal)
            }}
          />
          <ContextMenu at={menuFor?.at ?? null} label={menuFor ? `${menuFor.tab.title} actions` : 'Tab actions'} onClose={() => setMenuFor(null)}>
            {menuFor ? <TabMenuItems tab={menuFor.tab} onRename={() => setRenaming(menuFor.tab)} onClose={() => closeTab(menuFor.tab)} /> : null}
          </ContextMenu>
          <CloseRunning
            tab={confirming}
            onCancel={() => {
              // As after the rename dialog: the keys go to the terminal, not back to the row or button that asked.
              setConfirming(null)
              if (tab) focusTerminal(tab.terminal)
            }}
            onClose={(t) => {
              setConfirming(null)
              closeNow(t)
            }}
          />
          {project ? <InviteDialog project={project} tabs={tabs} open={sharing} onClose={() => setSharing(false)} /> : null}
        </>
      )}
      <Toasts />
    </div>
  )
}

/** The terminal view stays mounted while no tab is shown, so the one xterm.js view and its WebGL context live on. */
function TerminalViewSlot({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div className="slot" hidden={hidden}>
      {children}
    </div>
  )
}

const fail = (e: unknown) => toast(why(e), { error: true })

function TabActions({ tab, onRename, onClose }: { tab: TabInfo; onRename: () => void; onClose: () => void }) {
  return (
    <Menu
      label="Tab actions"
      where="end"
      trigger={(t) => (
        <button type="button" className="al-ghost al-icon al-small" aria-label="Tab actions" {...t}>
          <Icon name="dots" />
        </button>
      )}
    >
      <TabMenuItems tab={tab} onRename={onRename} onClose={onClose} />
    </Menu>
  )
}

/** A tab's actions: in its … menu in the header, and in the menu a right click on its row opens. */
function TabMenuItems({ tab, onRename, onClose }: { tab: TabInfo; onRename: () => void; onClose: () => void }) {
  const { session } = useApp()
  return (
    <>
      <MenuItem onSelect={onRename}>
        <Icon name="pen" />
        <span className="al-lbl">Rename…</span>
      </MenuItem>
      <MenuItem onSelect={() => void session.call('terminal.fit', { terminal: tab.terminal }).catch(fail)}>
        <Icon name="fit" />
        <span className="al-lbl">Fit to this screen</span>
      </MenuItem>
      <hr />
      <MenuItem danger onSelect={onClose}>
        <Icon name="close" />
        <span className="al-lbl">Close tab</span>
      </MenuItem>
    </>
  )
}
