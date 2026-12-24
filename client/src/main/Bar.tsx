// The window's bar, two rows. The title row: the project dropdown on the left; the plugins' bar slots, the overlay
// mark, Share and the panels' buttons on the right. In the desktop app on macOS it is the window's title bar: the
// system's is hidden, its window buttons sit at the row's left, and the row's empty part drags the window. The tab row
// below it: the tabs, +, and the count of all tabs when the row overflows. A guest's bar: the project's name, its chip
// and the shared tabs; no +, no Share, no panels.

import type { CommandHandlers, TabCommand } from '@agentloft/sdk/commands.ts'
import { chord, conflicts, keyOf, show } from '@agentloft/sdk/keymap.ts'
import { keyOf as keyOfTop, topOf } from '@agentloft/sdk/layout.ts'
import type { Launch, MenuEntry, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useState } from 'react'
import { newId } from '../ui/id.ts'
import { useApp, useWin, why, type Win } from '../context.ts'
import type { Model } from '../session/model.ts'
import { navigate } from '../router.ts'
import { Icon, KindMark } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { paneCommands } from './Centre.tsx'
import { where } from '../keys.ts'
import { agentGlyph, useAgents } from './agents.ts'
import { entriesFor, launchHint, PAGE_WORDS, PLACE_WORDS } from './entries.ts'
import { openEntryByKey } from './Overlays.tsx'
import { OverlayMark } from './OverlayMark.tsx'
import { PanelButtons } from './Panels.tsx'
import { ProjectMenu } from './ProjectMenu.tsx'
import { openSwitcher } from './Switcher.tsx'
import { GroupDialogs } from './TabMenu.tsx'
import { TabRow } from './TabRow.tsx'
import { openProjects } from './tabs.ts'
import './bar.css'
import { BarSlots } from '../plugins/BarSlot.tsx'
import { AgentEntryRow } from '../agents/AgentEntryRow.tsx'
import { readiness } from '../agents/readiness.ts'
import { useAgentStart } from '../agents/useAgentStart.tsx'
import { StartDialog } from '../agents/StartDialog.tsx'
import { unlisted } from '../agents/menuAgents.ts'
import { toast } from '../ui/toast.tsx'

/** The window's keys for tabs, projects and Settings; the bar and the centre have them. */
export function tabCommands(w: Win, m: Model): Pick<CommandHandlers, TabCommand | 'settings' | 'openProject'> {
  const owner = !w.guest && w.project !== null
  const project = (n: number) => () => {
    const p = openProjects(m)[n - 1]
    if (p) w.actions.openProject(p.id)
  }
  const focusedInRow = () => {
    const t = w.view.focused
    return t !== null && topOf(w.layout, t) ? t : null
  }
  return {
    ...paneCommands(w),
    newTab: owner
      ? () => {
          const id = m.settings?.newTabDefault
          if (id && entriesFor(m.settings?.newTabMenu ?? [], w.project!.id).some((e) => e.id === id)) void w.actions.openEntry(id)
          else void w.actions.open({ kind: 'shell' })
        }
      : null,
    newTabMenu: owner ? () => document.querySelector<HTMLButtonElement>('.bar .plus')?.click() : null,
    closeTab: owner
      ? () => {
          const t = focusedInRow()
          const top = w.layout.main.find((x) => keyOfTop(x) === w.view.selected)
          if (t !== null) w.actions.close([t])
          else if (top?.kind === 'page') w.actions.closePage(top.page)
        }
      : null,
    // Both keys open the switcher: every tab, most recent first.
    nextTab: () => openSwitcher(w),
    previousTab: () => openSwitcher(w, true),
    searchTabs: () => w.ask({ kind: 'find' }),
    project1: owner ? project(1) : null,
    project2: owner ? project(2) : null,
    project3: owner ? project(3) : null,
    project4: owner ? project(4) : null,
    project5: owner ? project(5) : null,
    project6: owner ? project(6) : null,
    project7: owner ? project(7) : null,
    project8: owner ? project(8) : null,
    project9: owner ? project(9) : null,
    settings: w.guest ? null : () => navigate({ page: 'settings' }),
    openProject: w.guest ? null : () => w.ask({ kind: 'openProject' }),
  }
}

export function Bar() {
  const { model } = useApp()
  const w = useWin()
  const { project, guest, ask } = w
  const [overflow, setOverflow] = useState(false)
  const all = project ? (model.tabs[project.id]?.length ?? 0) : 0
  const watching = project && model.access ? model.access.guests.filter((g) => g.project === project.id && g.online) : []
  const onOverflow = useCallback((over: boolean) => setOverflow(over), [])

  return (
    <header className="bar">
      <div className="titlerow">
        <ProjectMenu />
        {guest ? (
          <span className="al-chip guestbar" data-tone="accent">
            Guest · read only
          </span>
        ) : null}
        <span className="grow" />
        <BarSlots />
        <OverlayMark />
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
        <PanelButtons />
      </div>
      {project ? (
        <div className="tabline">
          <TabRow onOverflow={onOverflow} />
          {guest ? null : (
            <PlusMenu
              project={project}
              onOpen={(e) => {
                // An entry for a panel or the quick terminal opens there; one for the tab row opens here, named by its label.
                if (e.place === 'tab') void w.actions.open(e.launch, e.launch.kind === 'shell' ? {} : { title: e.label })
                else openEntryByKey(w, e.id, model.settings?.newTabMenu ?? [])
              }}
              onLaunch={(launch, title) => void w.actions.open(launch, { title })}
              onCommand={() => ask({ kind: 'command' })}
              onPage={() => void w.actions.openPage()}
            />
          )}
          {overflow ? (
            <button type="button" className="alltabs" aria-label={`All ${all} tabs`} title="All tabs" onClick={() => ask({ kind: 'find' })}>
              {all}
              <Icon name="chev" />
            </button>
          ) : null}
        </div>
      ) : null}
      <GroupDialogs />
    </header>
  )
}

/** The key that opens an entry here: its own when it works, else ⌘T's for the default entry. */
function entryKeyHere(e: MenuEntry, isDefault: boolean): string | null {
  const w = where()
  if (e.shortcut && chord(e.shortcut, w.preset)) {
    const lost = conflicts(e.shortcut, w, e.id).some((c) => c.on === 'here' && (c.what.kind === 'core' || c.what.kind === 'never'))
    if (!lost) return show(e.shortcut, w)
  }
  return isDefault ? keyOf('newTab', w) : null
}

/** + : the New tab menu, agents first. Each row says where it opens and its key; Command… asks for a command line. */
function PlusMenu({
  project,
  onOpen,
  onLaunch,
  onCommand,
  onPage,
}: {
  project: ProjectInfo
  onOpen: (entry: MenuEntry) => void
  /** Opens one agent in a tab of its own, from Agent and model…. */
  onLaunch: (launch: Launch, title: string) => void
  onCommand: () => void
  onPage: () => void
}) {
  const { model, session } = useApp()
  const agents = useAgents()
  const entries = entriesFor(model.settings?.newTabMenu ?? [], project.id)
  const unlistedAgents = unlisted(model.settings?.newTabMenu ?? [], agents, model.plugins, project.id, model.settings?.newTabDismissed)
  /** An agent with no entry yet: used once, it gets its own entry at the end of the menu, and its New chip goes. */
  const startNew = (e: MenuEntry) => {
    const menu = model.settings?.newTabMenu
    if (menu) {
      const kept = { ...e, id: newId() }
      void session.call('settings.set', { key: 'newTabMenu', value: [...menu, kept] }).catch((err: unknown) => toast(`Not added to the New tab menu: ${why(err)}`, { error: true }))
    }
    onOpen(e)
  }
  const defaultId = model.settings?.newTabDefault
  const start = useAgentStart(project)
  const [choosing, setChoosing] = useState(false)
  const row = (e: MenuEntry) => {
    const key = entryKeyHere(e, e.id === defaultId)
    if (e.launch.kind === 'agent') {
      const launch = e.launch
      const info = agents?.find((a) => a.id === launch.agent)
      // Until the daemon's list arrives, a row starts as it is: the daemon refuses what cannot start.
      const on = info ? (model.plugins?.find((p) => p.id === info.plugin)?.on.includes(project.id) ?? true) : true
      const ready = agents ? readiness(info, on) : readiness({ state: 'checking' }, true)
      return (
        <AgentEntryRow
          key={e.id}
          glyph={agentGlyph(launch, agents)}
          label={e.label}
          hint={PLACE_WORDS[e.place] ?? launchHint(launch, agents, e.label)}
          keyText={key}
          ready={ready}
          onSelect={() => start.choose(info, ready, () => onOpen(e))}
        />
      )
    }
    return (
      <MenuItem key={e.id} onSelect={() => onOpen(e)}>
        <KindMark kind={e.launch.kind} />
        <span className="al-lbl">{e.label}</span>
        <span className="al-hint">{PLACE_WORDS[e.place] ?? launchHint(e.launch, agents)}</span>
        {key ? <span className="al-key">{key}</span> : null}
      </MenuItem>
    )
  }
  const forAgents = entries.filter((e) => e.launch.kind === 'agent')
  const forTerminal = entries.filter((e) => e.launch.kind !== 'agent')
  return (
    <>
    <Menu
      label="New tab"
      trigger={(t) => (
        <button type="button" className="plus" aria-label="New tab" title="New tab" {...t}>
          <Icon name="plus" />
        </button>
      )}
    >
      {forAgents.length || unlistedAgents.length ? <div className="al-menu-cap">Agents</div> : null}
      {forAgents.map(row)}
      {unlistedAgents.map((e) => {
        const launch = e.launch as Extract<Launch, { kind: 'agent' }>
        const info = agents?.find((a) => a.id === launch.agent)
        const ready = { ...readiness(info, true), fresh: true }
        return (
          <AgentEntryRow
            key={e.id}
            glyph={agentGlyph(launch, agents)}
            label={e.label}
            hint={launchHint(launch, agents, e.label)}
            keyText={null}
            ready={ready}
            onSelect={() => start.choose(info, ready, () => startNew(e))}
          />
        )
      })}
      {agents?.length ? (
        <MenuItem onSelect={() => setChoosing(true)}>
          <span className="al-am more" aria-hidden="true">
            …
          </span>
          <span className="al-lbl">Agent and model…</span>
        </MenuItem>
      ) : null}
      <div className="al-menu-cap">Terminal</div>
      {forTerminal.map(row)}
      <MenuItem onSelect={onCommand}>
        <Icon name="term" />
        <span className="al-lbl">Command…</span>
      </MenuItem>
      <div className="al-menu-cap">Page</div>
      <MenuItem onSelect={onPage}>
        <Icon name="browser" />
        <span className="al-lbl">Browser</span>
        <span className="al-hint">{PAGE_WORDS[model.settings?.browserPlace ?? 'panel']}</span>
      </MenuItem>
      <hr />
      <MenuItem onSelect={() => navigate({ page: 'settings', section: 'new-tab' })}>
        <Icon name="pen" />
        <span className="al-lbl">Edit this menu…</span>
      </MenuItem>
    </Menu>
    {start.node}
    {choosing ? (
      <StartDialog
        project={project}
        onClose={() => setChoosing(false)}
        onStart={(launch, info) => {
          const on = model.plugins?.find((p) => p.id === info.plugin)?.on.includes(project.id) ?? true
          start.choose(info, readiness(info, on), () => onLaunch(launch, info.label))
        }}
      />
    ) : null}
    </>
  )
}
