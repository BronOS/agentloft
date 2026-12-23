// The name of what a side panel shows, which is also the list of everything open there: a row each (status or icon, name,
// its state in words) with its ✕, as in a group's ▾ list. The name carries what the rows would say too late: a row
// that is new, and "!" when a program out of sight needs the person. Its right click, or Shift+F10, is the menu of the
// one on show, a row's is that row's; Delete closes the one it is pressed on.

import type { ReactNode } from 'react'
import { useWin } from '../context.ts'
import { pageName } from '../browser/names.ts'
import { roomName, roomWords } from '../rooms/names.ts'
import { RoomSign } from '../rooms/RoomSign.tsx'
import { Icon } from '../ui/kit.tsx'
import { Menu, MenuItem, menuUnder, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import type { DockTab } from './Panels.tsx'
import { LeafMark } from './TabMenu.tsx'
import { TabMarks } from './TabMarks.tsx'
import { needsYou, tabStatus, viewName } from './tabs.ts'

const mark = (d: DockTab): ReactNode =>
  d.tab ? <TabMarks tab={d.tab} /> : <LeafMark leaf={d.view !== undefined ? { view: d.view } : d.page !== undefined ? { page: d.page } : { room: d.room }} />

export function PanelPick({ label, open, on, unseen, show, menu }: { label: string; open: DockTab[]; on: DockTab; unseen: ReadonlySet<string>; show(d: DockTab): void; menu(key: string, at: MenuAt): void }): ReactNode {
  const { views, pages, rooms, actions } = useWin()
  const name = (d: DockTab): string =>
    d.tab ? d.tab.title : d.view !== undefined ? viewName(views.get(d.view), d.view) : d.page !== undefined ? pageName(pages.get(d.page), d.page) : roomName(rooms.get(d.room))
  const words = (d: DockTab): string => {
    if (d.tab) return tabStatus(d.tab)?.label ?? (d.tab.kind === 'command' ? 'running' : 'shell')
    if (d.view !== undefined) return views.get(d.view)?.pluginName ?? 'view'
    if (d.page !== undefined) return 'page'
    const r = rooms.get(d.room)
    return r ? roomWords(r) : 'room'
  }
  const close = (d: DockTab) =>
    d.tab ? actions.close([d.tab.terminal]) : d.view !== undefined ? actions.closeView(d.view) : d.page !== undefined ? actions.closePage(d.page) : actions.closeRoom(d.room)
  const badge = (d: DockTab) => {
    const b = d.view === undefined ? undefined : views.get(d.view)?.badge
    return b ? <span className="al-badge al-quiet">{b}</span> : null
  }
  const needs = open.filter((d) => d !== on && d.tab && needsYou(d.tab)).map(name)
  return (
    <Menu
      label={`Open in the ${label.toLowerCase()}`}
      className="members panel-open"
      trigger={(t) => (
        <button
          type="button"
          className="ppick"
          title={`Everything open in this panel${needs.length ? `. ${needs.join(', ')} ${needs.length > 1 ? 'need' : 'needs'} you` : ''}. Right-click to move this one.`}
          aria-keyshortcuts="Delete"
          onContextMenu={(e) => {
            // Opens on the release, as a tab's does (WebKit fires this on the press).
            e.preventDefault()
            openOnRelease(e, (at) => menu(on.key, at))
          }}
          {...t}
          onKeyDown={(e) => {
            if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
              e.preventDefault()
              menu(on.key, menuUnder(e.currentTarget))
            } else if (e.key === 'Delete') {
              e.preventDefault()
              close(on)
            } else t.onKeyDown(e)
          }}
        >
          {mark(on)}
          <span className="nm">{name(on)}</span>
          {on.tab ? <RoomSign terminal={on.tab.terminal} /> : null}
          {badge(on)}
          {open.length > 1 ? (
            <span className="of">
              {open.indexOf(on) + 1} of {open.length}
            </span>
          ) : null}
          {unseen.size ? <span className="al-badge al-quiet">new</span> : null}
          {needs.length ? (
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawn mark, not a picture
            <span className="alert" role="img" aria-label={`${needs.join(', ')} ${needs.length > 1 ? 'need' : 'needs'} you`}>
              !
            </span>
          ) : null}
          <Icon name="chev" />
        </button>
      )}
    >
      {open.map((d) => (
        <div className="mrow" role="none" key={d.key}>
          <MenuItem
            role="menuitemradio"
            aria-checked={d === on}
            onSelect={() => show(d)}
            onContextMenu={(e) => {
              e.preventDefault()
              const back = e.currentTarget.closest('.ch')?.querySelector<HTMLElement>('.ppick') ?? null
              openOnRelease(e, (at) => menu(d.key, { ...at, back }))
            }}
            onKeyDown={(e) => {
              if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                e.preventDefault()
                menu(d.key, { ...menuUnder(e.currentTarget), back: e.currentTarget.closest('.ch')?.querySelector<HTMLElement>('.ppick') ?? null })
              } else if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault()
                close(d)
              }
            }}
          >
            {mark(d)}
            <span className="al-lbl">{name(d)}</span>
            {d.tab ? <RoomSign terminal={d.tab.terminal} still /> : null}
            {badge(d)}
            {unseen.has(d.key) ? <span className="al-badge al-quiet">new</span> : null}
            <span className="al-hint">{words(d)}</span>
          </MenuItem>
          <button
            type="button"
            className="rx"
            role="menuitem"
            tabIndex={-1}
            aria-label={`Close ${name(d)}`}
            title={d.tab ? 'Close: ends the program (Delete)' : d.room !== undefined ? 'Close the room: asks first (Delete)' : 'Close this one (Delete)'}
            onClick={(e) => {
              e.currentTarget.closest<HTMLElement>('.al-menu')?.hidePopover()
              close(d)
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      ))}
    </Menu>
  )
}
