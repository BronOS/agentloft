// ▾ beside a group's or split's tab: its member list. One row per member (status, name, its state in words, "· shown"
// or "· focused", and ✕ for that one), then Ungroup <member>, Rename…, Equalize (a split), Ungroup all and Close all.
// Picking a row shows that member in its group, or moves the focus to its pane; which one is shown is this window's
// own. A guest gets the rows only. `!` on ▾ marks a member out of sight that needs the person.

import { RoomSign } from '../rooms/RoomSign.tsx'
import { keyOf, leafKey, panes } from '@agentloft/sdk/layout.ts'
import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Item, Top } from '@agentloft/sdk/protocol.gen.ts'
import { useState } from 'react'
import { useHere, useWin } from '../context.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Icon, KindMark } from '../ui/kit.tsx'
import { menuUnder, openOnRelease, Menu, MenuItem, type MenuAt } from '../ui/menu.tsx'
import { blockCaption, BlockItems, itemOf, TabMenu } from './TabMenu.tsx'
import { currentMember, focusedPane, isLone, itemName, leafItem, leafOf, leaves, type Lone, tabStatus, type RowItem } from './tabs.ts'
import { TabMarks } from './TabMarks.tsx'

type Block = Exclude<Top, Lone>

/** A member's state in words: a pane's own, a split member's its first pane's. */
function words(i: Item, tabs: ReadonlyMap<number, TabInfo>): { st: ReturnType<typeof tabStatus>; text: string } {
  if (i.kind === 'view' || i.kind === 'page' || i.kind === 'room' || i.kind === 'file') return { st: null, text: i.kind }
  const t = tabs.get(panes(i)[0]!)
  const st = t ? tabStatus(t) : null
  return { st, text: st?.label ?? (t?.kind === 'command' ? 'running' : 'shell') }
}

export function MemberList({ top, row }: { top: Block; row: RowItem }) {
  const { tabs, views, pages, rooms, files, news, view, guest, actions, layout, project } = useWin()
  const { pick } = useHere()
  const group = top.kind === 'group'
  const members: Item[] = group ? top.members : leaves(top).map(leafItem)
  const cur = currentMember(top, view)
  const name = itemName(top, tabs, views, pages, rooms, files)
  const choose = (m: Item) => {
    if (!project) return
    // A split member of a group comes back with the pane chosen in it before.
    pick(project.id, isLone(m) ? leafOf(m) : focusedPane(m, view))
  }
  const ungroupCur = () => {
    if (!cur) return
    const at = layout.main.findIndex((t) => keyOf(t) === keyOf(top))
    const next = layout.main[at + 1]
    void actions.move(itemOf(cur), {
      kind: 'tab',
      ...(next ? { before: itemOf(next) } : {}),
    })
  }
  // The member whose own menu is open, and where.
  const [menu, setMenu] = useState<{ key: string; at: MenuAt } | null>(null)
  const closeOne = (m: Item) => (m.kind === 'pane' ? actions.close([m.terminal]) : m.kind === 'view' ? actions.closeView(m.placement) : m.kind === 'page' ? actions.closePage(m.page) : m.kind === 'room' ? actions.closeRoom(m.room) : m.kind === 'file' ? actions.closeFile(m.file) : actions.close(panes(m)))

  return (
    <Menu
      label={`${name}: ${members.length} tabs`}
      className="members"
      trigger={(t) => (
        <button
          type="button"
          className="caret"
          tabIndex={-1}
          aria-label={`${row.count} ${group ? 'tabs in the group' : 'panes in the split'}: list them`}
          title={`The ${top.kind}’s ${row.count} tabs${row.needs.length ? `. ${row.needs.join(', ')} ${row.needs.length > 1 ? 'need' : 'needs'} you` : ''}`}
          {...t}
          // It only opens the list: the tab on show and the keys stay; a pick in the list shows the member.
          onClick={() => {
            setMenu(null)
            t.onClick()
          }}
          // Closed without a pick (Esc): the keys go back to the pane they were in, not to ▾.
          onFocus={(e) => {
            const from = e.relatedTarget as HTMLElement | null
            if (from?.closest('.al-menu.members') && view.focused !== null) focusTerminal(view.focused)
          }}
        >
          <Icon name="chev" />
          {row.count}
          {row.needs.length ? (
            <span className="alert" aria-hidden="true">
              !
            </span>
          ) : null}
        </button>
      )}
    >
      <div className="al-menu-cap">{blockCaption(top, tabs, views, pages, rooms, files)}</div>
      {members.map((m) => {
        const on = cur !== null && keyOf(m) === keyOf(cur)
        const w = words(m, tabs)
        const n = itemName(m, tabs, views, pages, rooms, files)
        return (
          <div className="mrow" role="none" key={keyOf(m)}>
            <MenuItem
              role="menuitemradio"
              aria-checked={on}
              onSelect={() => choose(m)}
              onContextMenu={
                guest
                  ? undefined
                  : (e) => {
                      // The member's own menu, as on its tab: it opens on the release (WebKit fires this on the press).
                      e.preventDefault()
                      openOnRelease(e, (at) => setMenu({ key: keyOf(m), at }))
                    }
              }
              onKeyDown={
                guest
                  ? undefined
                  : (e) => {
                      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                        e.preventDefault()
                        setMenu({ key: keyOf(m), at: menuUnder(e.currentTarget) })
                      } else if (e.key === 'Delete' || e.key === 'Backspace') {
                        e.preventDefault()
                        closeOne(m)
                      }
                    }
              }
            >
              {m.kind === 'split' ? <Icon name="split" /> : m.kind === 'view' ? <Icon name={views.get(m.placement)?.pluginIcon ?? 'puzzle'} /> : m.kind === 'page' ? <Icon name="browser" /> : m.kind === 'room' ? <Icon name="room" /> : m.kind === 'file' ? <Icon name="file" /> : tabs.get(m.terminal) ? <TabMarks tab={tabs.get(m.terminal)!} /> : <KindMark kind="shell" />}
              <span className="al-lbl">{n}</span>
              {m.kind === 'pane' ? <RoomSign terminal={m.terminal} still /> : null}
              {leaves(m).some((l) => news.has(leafKey(l))) ? <span className="al-badge">new</span> : null}
              <span className="al-hint">
                {w.text}
                {on ? (group ? ' · shown' : ' · focused') : ''}
              </span>
            </MenuItem>
            {guest ? null : (
              <button
                type="button"
                className="rx"
                role="menuitem"
                tabIndex={-1}
                aria-label={`Close ${n}`}
                title="Close this one (Delete)"
                onClick={(e) => {
                  e.currentTarget.closest<HTMLElement>('.al-menu')?.hidePopover()
                  closeOne(m)
                }}
              >
                <Icon name="close" />
              </button>
            )}
            {guest || menu?.key !== keyOf(m) ? null : (
              <TabMenu top={top} leaf={isLone(m) ? leafOf(m) : focusedPane(m, view)} at={menu.at} onClose={() => setMenu(null)} />
            )}
          </div>
        )
      })}
      {guest ? null : (
        <>
          <hr />
          {cur ? (
            <MenuItem onSelect={ungroupCur}>
              <Icon name="ungroup" />
              <span className="al-lbl">Ungroup {itemName(cur, tabs, views, pages, rooms, files)}</span>
            </MenuItem>
          ) : null}
          <BlockItems top={top} />
        </>
      )}
    </Menu>
  )
}
