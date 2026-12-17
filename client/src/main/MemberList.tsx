// ▾ beside a group's or split's tab: its member list. One row per member (status, name, its state in words, "· shown"
// or "· focused", and ✕ for that one), then Ungroup <member>, Rename…, Equalize (a split), Ungroup all and Close all.
// Picking a row shows that member in its group, or moves the focus to its pane; which one is shown is this window's
// own. A guest gets the rows only. `!` on ▾ marks a member out of sight that needs the person.

import { keyOf, panes } from '@agentloft/sdk/layout.ts'
import type { Item, TabInfo, Top } from '@agentloft/sdk/protocol.gen.ts'
import { useHere, useWin } from '../context.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Icon, KindMark, Status } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { blockCaption, BlockItems, itemOf } from './TabMenu.tsx'
import { currentMember, focusedPane, itemName, tabStatus, type RowItem } from './tabs.ts'

type Block = Exclude<Top, { kind: 'pane' }>

/** A member's state in words: a pane's own, a split member's its first pane's. */
function words(i: Item, tabs: ReadonlyMap<number, TabInfo>): { st: ReturnType<typeof tabStatus>; text: string } {
  const t = tabs.get(panes(i)[0]!)
  const st = t ? tabStatus(t) : null
  return { st, text: st?.label ?? (t?.kind === 'command' ? 'running' : 'shell') }
}

export function MemberList({ top, row }: { top: Block; row: RowItem }) {
  const { tabs, view, guest, actions, layout, project } = useWin()
  const { pick } = useHere()
  const group = top.kind === 'group'
  const members: Item[] = group ? top.members : panes(top).map((terminal) => ({ kind: 'pane' as const, terminal }))
  const cur = currentMember(top, view)
  const name = itemName(top, tabs)
  const choose = (m: Item) => {
    if (!project) return
    // A split member of a group comes back with the pane chosen in it before.
    pick(project.id, m.kind === 'pane' ? m.terminal : focusedPane(m, view))
  }
  const ungroupCur = () => {
    if (!cur) return
    const at = layout.main.findIndex((t) => keyOf(t) === keyOf(top))
    const next = layout.main[at + 1]
    void actions.move(cur.kind === 'pane' ? { kind: 'terminal', terminal: cur.terminal } : { kind: 'node', node: cur.id }, {
      kind: 'tab',
      ...(next ? { before: itemOf(next) } : {}),
    })
  }
  const closeOne = (m: Item) => (m.kind === 'pane' ? actions.close([m.terminal]) : actions.close(panes(m)))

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
          onClick={t.onClick}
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
      <div className="al-menu-cap">{blockCaption(top, tabs)}</div>
      {members.map((m) => {
        const on = cur !== null && keyOf(m) === keyOf(cur)
        const w = words(m, tabs)
        const n = itemName(m, tabs)
        return (
          <div className="mrow" role="none" key={keyOf(m)}>
            <MenuItem
              role="menuitemradio"
              aria-checked={on}
              onSelect={() => choose(m)}
              onKeyDown={
                guest
                  ? undefined
                  : (e) => {
                      if (e.key === 'Delete' || e.key === 'Backspace') {
                        e.preventDefault()
                        closeOne(m)
                      }
                    }
              }
            >
              {m.kind === 'split' ? <Icon name="split" /> : w.st ? <Status st={w.st.st} label={w.st.label} /> : <KindMark kind={tabs.get(m.terminal)?.kind ?? 'shell'} />}
              <span className="al-lbl">{n}</span>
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
          </div>
        )
      })}
      {guest ? null : (
        <>
          <hr />
          {cur ? (
            <MenuItem onSelect={ungroupCur}>
              <Icon name="ungroup" />
              <span className="al-lbl">Ungroup {itemName(cur, tabs)}</span>
            </MenuItem>
          ) : null}
          <BlockItems top={top} />
        </>
      )}
    </Menu>
  )
}
