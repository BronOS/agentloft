// The window's bar, across the window: the title row. The project dropdown on the left; the plugins' bar slots, the overlay
// mark, Share and the panels' buttons on the right. In the desktop app on macOS it is the window's title bar: the
// system's is hidden, its window buttons sit at the row's left, and the row's empty part drags the window. A guest's bar:
// the project's name and its chip; no Share, no panels. The tabs are the head of the centre's card (TabLine.tsx, ADR 0066);
// only a phone has them in the bar, as a second row.

import type { CommandHandlers, TabCommand } from '@agentloft/sdk/commands.ts'
import { keyOf as keyOfTop, topOf } from '@agentloft/sdk/layout.ts'
import { useApp, useWin, type Win } from '../context.ts'
import type { Model } from '../session/model.ts'
import { fileWithKeys } from '../files/keys.ts'
import { navigate } from '../router.ts'
import { Icon } from '../ui/kit.tsx'
import { paneCommands } from './Centre.tsx'
import { entriesFor } from './entries.ts'
import { OverlayMark } from './OverlayMark.tsx'
import { PanelButtons } from './Panels.tsx'
import { ProjectMenu } from './ProjectMenu.tsx'
import { openSwitcher } from './Switcher.tsx'
import { GroupDialogs } from './TabMenu.tsx'
import { TabLine } from './TabLine.tsx'
import { openProjects } from './tabs.ts'
import './bar.css'
import { BarSlots } from '../plugins/BarSlot.tsx'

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
    newTabMenu: owner ? () => document.querySelector<HTMLButtonElement>('.tabline .plus')?.click() : null,
    closeTab: owner
      ? () => {
          const file = fileWithKeys()
          if (file !== null) return w.actions.closeFile(file)
          const t = focusedInRow()
          const top = w.layout.main.find((x) => keyOfTop(x) === w.view.selected)
          if (t !== null) w.actions.close([t])
          else if (top?.kind === 'page') w.actions.closePage(top.page)
          else if (top?.kind === 'file') w.actions.closeFile(top.file)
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
  const { project, guest, ask, panels } = w
  const watching = project && model.access ? model.access.guests.filter((g) => g.project === project.id && g.online) : []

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
      {panels.phone ? <TabLine /> : null}
      <GroupDialogs />
    </header>
  )
}
