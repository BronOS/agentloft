// A tab's right-click menu. A plain tab: Rename…, Split ›, Group ›, the panels, Close. A member of a group or split
// has Ungroup instead of Group ›. A group's or split's tab: the shown or focused member's own menu, then a section
// with the group's own items (the same as at the end of its ▾ list). Every change goes through the window's actions;
// the daemon's layout comes back and the row draws it.

import { filesOf, keyOf, pagesOf, panes, placements, roomsOf } from '@agentloft/sdk/layout.ts'
import type { Docked, Item, Layout, LayoutItem, Leaf, MoveTo, NodeId, Overlay, PagePlace, TabInfo, Top, Zone } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore, type ReactNode } from 'react'
import { useApp, useHere, useWin, why } from '../context.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Icon, Status } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { PluginMenuItems } from '../plugins/ActionButtons.tsx'
import { ContextMenu, MenuItem, SubMenu, type MenuAt } from '../ui/menu.tsx'
import { refusalWords } from './actions.ts'
import { moveInSplit } from './moveInSplit.ts'
import { CloseGroup, RenameNode } from './dialogs.tsx'
import { PLACES } from '../browser/PageFrame.tsx'
import type { Pages } from '../browser/names.ts'
import { ownOf, type Files } from '../files/names.ts'
import { download, REVEAL, reveal, saveCopy } from '../files/system.ts'
import { seatOf, type Rooms } from '../rooms/names.ts'
import { isLone, itemName, label, leafItem, leafOf, type Lone, type Views } from './tabs.ts'
import { TabMarks } from './TabMarks.tsx'

/** A tab of the row as the layout names it in a move. */
export function itemOf(t: Top | Item): LayoutItem {
  return t.kind === 'pane'
    ? { kind: 'terminal', terminal: t.terminal }
    : t.kind === 'view'
      ? { kind: 'view', placement: t.placement }
      : t.kind === 'page'
        ? { kind: 'page', page: t.page }
      : t.kind === 'room'
        ? { kind: 'room', room: t.room }
      : t.kind === 'file'
        ? { kind: 'file', file: t.file }
        : { kind: 'node', node: t.id }
}

/** Where a tab goes when it leaves its group or split: a tab of its own right after it. */
function afterTop(l: Layout, top: Top) {
  const next = l.main[l.main.findIndex((t) => keyOf(t) === keyOf(top)) + 1]
  return next ? { kind: 'tab' as const, before: itemOf(next) } : { kind: 'tab' as const }
}

// ── The questions a group or split asks for itself: its name, and closing it whole ──

type GroupAsk = { kind: 'rename' | 'close'; node: NodeId }
let asked: GroupAsk | null = null
const listeners = new Set<() => void>()
const setAsked = (a: GroupAsk | null) => {
  asked = a
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

/** Asks to rename a split or group, or to close it with every tab in it. */
export function askGroup(a: GroupAsk): void {
  setAsked(a)
}

/** The dialogs `askGroup` opens; drawn once by the bar. */
export function GroupDialogs(): ReactNode {
  const a = useSyncExternalStore(subscribe, () => asked)
  const { layout, tabs, views, pages, rooms, files, actions, view, guest } = useWin()
  const top = a ? (layout.main.find((t) => (t.kind === 'group' || t.kind === 'split') && t.id === a.node) ?? null) : null
  const node = top && (top.kind === 'group' || top.kind === 'split') ? top : null
  const back = () => {
    setAsked(null)
    if (view.focused !== null) focusTerminal(view.focused)
  }
  if (guest) return null
  return (
    <>
      <RenameNode
        node={a?.kind === 'rename' && node ? { id: node.id, kind: node.kind, name: node.name ?? itemName(node, tabs, views, pages, rooms, files) } : null}
        onClose={back}
      />
      <CloseGroup
        what={
          a?.kind === 'close' && node
            ? { kind: node.kind, name: itemName(node, tabs, views, pages, rooms, files), tabs: panes(node).flatMap((t) => tabs.get(t) ?? []) }
            : null
        }
        onCancel={back}
        onClose={(ts) => {
          setAsked(null)
          actions.close(
            ts.map((t) => t.terminal),
            { asked: true },
          )
        }}
      />
    </>
  )
}

/** The panels a tab can move to, in the order the menus list them, and each one's icon. */
export const DOCKS: readonly Zone[] = ['bottom', 'right', 'left']
export const DOCK_ICON = { bottom: 'panelB', right: 'panelR', left: 'panelL' } as const

// ── The items ──

/** A lone tab's mark where a terminal has its status: a view's, a page's, a room's or a file's. */
export function LeafMark({ leaf }: { leaf: Exclude<Leaf, number> }) {
  return 'view' in leaf ? (
    <ViewMark placement={leaf.view} />
  ) : (
    <span className="vic">
      <Icon name={'page' in leaf ? 'browser' : 'room' in leaf ? 'room' : 'file'} />
    </span>
  )
}

export /** A view's mark where a terminal has its status: the plugin's icon, or a status shape when it is not up. */
function ViewMark({ placement }: { placement: number }) {
  const { views } = useWin()
  const v = views.get(placement)
  if (v?.backend === 'restarting') return <Status st="busy" label="Its backend is restarting" />
  if (v?.backend === 'stopped') return <Status st="exited" label="Its backend stopped" />
  return (
    <span className="vic">
      <Icon name={v?.pluginIcon ?? 'puzzle'} />
    </span>
  )
}

/** Split ›: a pane's moves along its split, a new shell beside the tab, or another tab brought beside it, a plugin view's included. */
function SplitItems({ terminal }: { terminal: number }) {
  const { layout, tabs, views, pages, rooms, files, actions } = useWin()
  const others = layout.main.flatMap((t) => (t.kind === 'pane' && t.terminal !== terminal ? (tabs.get(t.terminal) ?? []) : []))
  const otherViews = layout.main.flatMap((t) => (isLone(t) && t.kind !== 'pane' ? [t] : []))
  const bring = (x: TabInfo, side: 'right' | 'down') =>
    void actions.move({ kind: 'terminal', terminal: x.terminal }, { kind: 'beside', pane: terminal, side })
  const bringView = (item: Item, side: 'right' | 'down') =>
    void actions.move(itemOf(item), { kind: 'beside', pane: terminal, side })
  const along = useAlong(terminal).length > 0
  return (
    <>
      <AlongItems leaf={terminal} />
      {along ? <hr /> : null}
      <MenuItem command="splitRight" onSelect={() => void actions.open({ kind: 'shell' }, { place: { kind: 'beside', pane: terminal, side: 'right' } })}>
        <Icon name="plus" />
        <span className="al-lbl">New shell to the right</span>
      </MenuItem>
      <MenuItem command="splitDown" onSelect={() => void actions.open({ kind: 'shell' }, { place: { kind: 'beside', pane: terminal, side: 'down' } })}>
        <Icon name="plus" />
        <span className="al-lbl">New shell below</span>
      </MenuItem>
      {others.length || otherViews.length ? (
        <>
          <hr />
          <div className="al-menu-cap">Bring a tab beside it</div>
          {others.map((x) => {
            return (
              <div className="srow" role="none" key={x.terminal}>
                <TabMarks tab={x} />
                <span className="nm">{label(x)}</span>
                <MenuItem className="sb" aria-label={`${label(x)}, to the right`} title="To the right" onSelect={() => bring(x, 'right')}>
                  <Icon name="split" />
                </MenuItem>
                <MenuItem className="sb" aria-label={`${label(x)}, below`} title="Below" onSelect={() => bring(x, 'down')}>
                  <Icon name="panelB" />
                </MenuItem>
              </div>
            )
          })}
          {otherViews.map((p) => {
            const name = itemName(p, tabs, views, pages, rooms, files)
            return (
              <div className="srow" role="none" key={keyOf(p)}>
                <LeafMark leaf={leafOf(p) as Exclude<Leaf, number>} />
                <span className="nm">{name}</span>
                <MenuItem className="sb" aria-label={`${name}, to the right`} title="To the right" onSelect={() => bringView(p, 'right')}>
                  <Icon name="split" />
                </MenuItem>
                <MenuItem className="sb" aria-label={`${name}, below`} title="Below" onSelect={() => bringView(p, 'down')}>
                  <Icon name="panelB" />
                </MenuItem>
              </div>
            )
          })}
        </>
      ) : null}
    </>
  )
}

const ALONG = [
  ['left', 'moveLeft'],
  ['right', 'moveRight'],
  ['up', 'moveUp'],
  ['down', 'moveDown'],
] as const

/** The ways a pane can move one place along the split it is in; none for any other. */
function useAlong(leaf: Leaf) {
  const { layout } = useWin()
  return ALONG.flatMap(([side, command]) => {
    const move = moveInSplit(layout, leaf, side)
    return move ? [{ side, command, move }] : []
  })
}

/** The first of Split ›, for a pane of a split. */
function AlongItems({ leaf }: { leaf: Leaf }): ReactNode {
  const { actions } = useWin()
  return useAlong(leaf).map(({ side, command, move }) => (
    <MenuItem key={side} className={`to-${side}`} command={command} onSelect={() => void actions.move(move.item, move.to)}>
      <Icon name="back" />
      <span className="al-lbl">Move {side}</span>
    </MenuItem>
  ))
}

/** Split › of a pane that is no terminal: only its moves, so only where it has one. */
function LeafSplit({ leaf }: { leaf: Exclude<Leaf, number> }): ReactNode {
  return useAlong(leaf).length ? (
    <SubMenu label="Split" icon="split">
      <AlongItems leaf={leaf} />
    </SubMenu>
  ) : null
}

/** Group ›: join a group, or make a new one with another tab or split ("a new group with X" moves X into this tab). */
function GroupItems({ terminal }: { terminal: number }) {
  const { layout, tabs, views, pages, rooms, files, actions, project } = useWin()
  const { pick } = useHere()
  const me: LayoutItem = { kind: 'terminal', terminal }
  const groups = layout.main.filter((t) => t.kind === 'group')
  const others = layout.main.filter((t) => t.kind !== 'group' && !(t.kind === 'pane' && t.terminal === terminal))
  const join = async (g: Top) => {
    if (isLone(g)) return
    // The tab joins the group and is the member it shows.
    if ((await actions.move(me, { kind: 'into', target: { kind: 'node', node: g.id } })) !== null && project) pick(project.id, terminal)
  }
  return (
    <>
      {groups.length ? <div className="al-menu-cap">Add to group</div> : null}
      {groups.map((g) => (
        <MenuItem key={keyOf(g)} onSelect={() => void join(g)}>
          <Icon name="stack" />
          <span className="al-lbl">{itemName(g, tabs, views, pages, rooms, files)}</span>
          <span className="al-hint">{g.kind === 'group' ? `${g.members.length} tabs` : ''}</span>
        </MenuItem>
      ))}
      {others.length ? <div className="al-menu-cap">New group with</div> : null}
      {others.map((o) => {
        const t = o.kind === 'pane' ? tabs.get(o.terminal) : undefined
        return (
          <MenuItem key={keyOf(o)} onSelect={() => void actions.move(itemOf(o), { kind: 'into', target: me })}>
            {o.kind === 'split' ? <Icon name="split" /> : t ? <TabMarks tab={t} /> : null}
            <span className="al-lbl">{itemName(o, tabs, views, pages, rooms, files)}</span>
          </MenuItem>
        )
      })}
      {!groups.length && !others.length ? (
        <MenuItem disabled onSelect={() => {}}>
          <span className="al-lbl">No other tabs</span>
        </MenuItem>
      ) : null}
    </>
  )
}

/** A tab's own items: a plain tab's, or a member's (`top` is then its group or split, and Ungroup replaces Group ›). */
export function OwnItems({ terminal, top }: { terminal: number; top: Top }): ReactNode {
  const { session } = useApp()
  const w = useWin()
  const { layout, tabs, actions, notice } = w
  const t = tabs.get(terminal)
  const inBlock = top.kind !== 'pane'
  return (
    <>
      <ItsRoom terminal={terminal} />
      {t?.file ? <FileActs project={t.project} path={t.file.path} ask={{ terminal }} /> : null}
      <MenuItem onSelect={() => w.ask({ kind: 'rename', item: { kind: 'terminal', terminal } })}>
        <Icon name="pen" />
        <span className="al-lbl">Rename…</span>
      </MenuItem>
      <SubMenu label="Split" icon="split">
        <SplitItems terminal={terminal} />
      </SubMenu>
      {inBlock ? (
        <MenuItem onSelect={() => void actions.move({ kind: 'terminal', terminal }, afterTop(layout, top))}>
          <Icon name="ungroup" />
          <span className="al-lbl">Ungroup</span>
        </MenuItem>
      ) : (
        <SubMenu label="Group" icon="stack">
          <GroupItems terminal={terminal} />
        </SubMenu>
      )}
      <hr />
      {DOCKS.map((where) => (
        <MenuItem key={where} onSelect={() => void actions.dock(`t${terminal}`, where)}>
          <Icon name={DOCK_ICON[where]} />
          <span className="al-lbl">Move to the {where} panel</span>
        </MenuItem>
      ))}
      <MenuItem
        onSelect={() =>
          void session.call('terminal.fit', { terminal }).catch((e: unknown) => notice(refusalWords(e), { error: true }))
        }
      >
        <Icon name="fit" />
        <span className="al-lbl">Fit to this screen</span>
      </MenuItem>
      <PluginMenuItems place="tabMenu" target={{ terminal }} />
      <hr />
      <MenuItem danger command="closeTab" onSelect={() => actions.close([terminal])}>
        <Icon name="close" />
        <span className="al-lbl">Close</span>
      </MenuItem>
    </>
  )
}

/** A group's or split's own items: in its ▾ list, and after its member's items in its tab's menu. */
export function BlockItems({ top }: { top: Exclude<Top, Lone> }): ReactNode {
  const { actions } = useWin()
  const n = panes(top).length
  return (
    <>
      <MenuItem onSelect={() => askGroup({ kind: 'rename', node: top.id })}>
        <Icon name="pen" />
        <span className="al-lbl">Rename {top.kind}…</span>
      </MenuItem>
      {top.kind === 'split' ? (
        <MenuItem onSelect={() => equalize(top.id)}>
          <Icon name="fit" />
          <span className="al-lbl">Equalize</span>
        </MenuItem>
      ) : null}
      <MenuItem onSelect={() => void actions.dissolve(top.id)}>
        <Icon name="ungroup" />
        <span className="al-lbl">Ungroup all</span>
      </MenuItem>
      <MenuItem danger onSelect={() => askGroup({ kind: 'close', node: top.id })}>
        <Icon name="close" />
        <span className="al-lbl">Close all ({n} tabs)…</span>
      </MenuItem>
    </>
  )
}

/** The caption naming a group or split in a menu. */
export function blockCaption(top: Exclude<Top, Lone>, tabs: ReadonlyMap<number, TabInfo>, views: Views, pages: Pages, rooms: Rooms, files: Files): string {
  return `${top.kind === 'group' ? '❐ Group' : '◫ Split'} “${itemName(top, tabs, views, pages, rooms, files)}”`
}

// ── Evening out a split: its sizes are this window's own (Centre keeps them) ──

const evens = new Set<(node: NodeId) => void>()
export function equalize(node: NodeId): void {
  for (const e of evens) e(node)
}
export function onEqualize(cb: (node: NodeId) => void): () => void {
  evens.add(cb)
  return () => void evens.delete(cb)
}

/** The menu a right click on a tab of the row opens; `focused`: the member it is about (a split's or group's). */
export function TabMenu({ top, leaf, at, onClose }: { top: Top | null; leaf: Leaf | null; at: MenuAt | null; onClose: () => void }) {
  const { tabs, views, pages, rooms, files, guest } = useWin()
  if (guest) return null
  if (leaf !== null && typeof leaf !== 'number') {
    const name = itemName(leafItem(leaf), tabs, views, pages, rooms, files)
    return (
      <ContextMenu at={top ? at : null} label={`${name}: ${'view' in leaf ? 'view' : 'page' in leaf ? 'page' : 'room' in leaf ? 'room' : 'file'}`} onClose={onClose}>
        <div className="al-menu-cap">{name}</div>
        <LeafSplit leaf={leaf} />
        {'view' in leaf ? <ViewItems placement={leaf.view} /> : 'page' in leaf ? <PageItems page={leaf.page} /> : 'room' in leaf ? <RoomItems room={leaf.room} /> : <FileItems file={leaf.file} />}
        {top && (top.kind === 'group' || top.kind === 'split') ? (
          <>
            <hr />
            <div className="al-menu-cap">{blockCaption(top, tabs, views, pages, rooms, files)}</div>
            <BlockItems top={top} />
          </>
        ) : null}
      </ContextMenu>
    )
  }
  const terminal = leaf
  const t = terminal !== null ? tabs.get(terminal) : undefined
  const name = t ? label(t) : ''
  const menuLabel = !top ? 'Tab' : top.kind === 'pane' ? `${name}: tab` : `${name} in ${itemName(top, tabs, views, pages, rooms, files)}`
  return (
    <ContextMenu at={top && terminal !== null ? at : null} label={menuLabel} onClose={onClose}>
      {top && terminal !== null ? (
        isLone(top) ? (
          <OwnItems terminal={terminal} top={top} />
        ) : (
          <>
            <div className="al-menu-cap">{name}</div>
            <OwnItems terminal={terminal} top={top} />
            <hr />
            <div className="al-menu-cap">{blockCaption(top, tabs, views, pages, rooms, files)}</div>
            <BlockItems top={top} />
          </>
        )
      ) : null}
    </ContextMenu>
  )
}

/** Where a view may go, as its manifest lists them: the tab row, and each panel. */
const PANEL_NAMES: Record<Zone, string> = { left: 'the left panel', right: 'the right panel', bottom: 'the bottom panel' }

/** A view's own items: Move to… the hosts its manifest lists, its plugin's items, Close. */
export function ViewItems({ placement }: { placement: number }): ReactNode {
  const { layout, views, actions } = useWin()
  const v = views.get(placement)
  const me: LayoutItem = { kind: 'view', placement }
  const inMain = layout.main.some((t) => placements(t).includes(placement))
  const docked = (['left', 'right', 'bottom'] as const).find((z) => layout[z].some((d) => 'placement' in d && d.placement === placement))
  const hosts = v?.hosts ?? []
  const moves: { label: string; icon: IconName; to: MoveTo }[] = [
    ...(hosts.includes('tab') && !inMain ? [{ label: 'Move to the tab row', icon: 'window' as const, to: { kind: 'tab' } as const }] : []),
    ...(hosts.includes('zone')
      ? (['left', 'right', 'bottom'] as const)
          .filter((z) => z !== docked)
          .map((z) => ({ label: `Move to ${PANEL_NAMES[z]}`, icon: DOCK_ICON[z], to: { kind: 'dock', where: z } as const }))
      : []),
  ]
  return (
    <>
      {moves.map((m) => (
        <MenuItem key={m.label} onSelect={() => void (m.to.kind === 'dock' ? actions.dock(`v${placement}`, m.to.where) : actions.move(me, m.to))}>
          <Icon name={m.icon} />
          <span className="al-lbl">{m.label}</span>
        </MenuItem>
      ))}
      <PluginMenuItems place="tabMenu" target={{ view: placement }} />
      <hr />
      <MenuItem danger onSelect={() => actions.closeView(placement)}>
        <Icon name="close" />
        <span className="al-lbl">Close view</span>
      </MenuItem>
    </>
  )
}

/** The room a tab's agent is in, to open from its menu. */
export function ItsRoom({ terminal }: { terminal: number }): ReactNode {
  const { rooms, actions } = useWin()
  const seat = seatOf(rooms, terminal)
  if (!seat) return null
  return (
    <>
      <MenuItem onSelect={() => void actions.showRoom(seat.room.id)}>
        <Icon name="room" />
        <span className="al-lbl">Open its room “{seat.room.title}”</span>
      </MenuItem>
      <hr />
    </>
  )
}

/** Where a page or a room is and may go: the items of its menu. */
function PlaceItems({ item, at, block, place }: { item: LayoutItem; at: PagePlace | null; block: Top | undefined; place: (k: PagePlace) => void }): ReactNode {
  const { layout, actions } = useWin()
  return (Object.keys(PLACES) as PagePlace[])
    .filter((k) => k !== at)
    .map((k) => (
      // In a split or group, "a tab" is a tab of its own.
      <MenuItem key={k} onSelect={() => void (k === 'tab' && block ? actions.move(item, afterTop(layout, block)) : place(k))}>
        <Icon name={PLACES[k].icon} />
        <span className="al-lbl">{PLACES[k].label}</span>
      </MenuItem>
    ))
}

/** A page's own items: where it may go, and Close. */
export function PageItems({ page }: { page: number }): ReactNode {
  const { layout, actions } = useWin()
  const at: PagePlace | null = layout.main.some((t) => t.kind === 'page' && t.page === page) ? 'tab' : layout.right.some((d) => 'page' in d && d.page === page) ? 'panel' : null
  const block = layout.main.find((t) => !isLone(t) && pagesOf(t).includes(page))
  return (
    <>
      <PlaceItems item={{ kind: 'page', page }} at={at} block={block} place={(k) => void actions.placePage(page, k)} />
      <hr />
      <MenuItem danger onSelect={() => actions.closePage(page)}>
        <Icon name="close" />
        <span className="al-lbl">Close page</span>
      </MenuItem>
    </>
  )
}

/** What can be done with the file a tab has: another opener for it, and its place in the system's own window. */
function FileActs({ project, path, ask }: { project: string; path: string; ask: { id: number; generation: number } | { terminal: number } }): ReactNode {
  const w = useWin()
  const { session } = useApp()
  const own = ownOf(path) !== null
  return (
    <>
      <MenuItem onSelect={() => w.ask({ kind: 'openWith', file: ask })}>
        <Icon name="list" />
        <span className="al-lbl">Open with…</span>
      </MenuItem>
      {own ? (
        <MenuItem onSelect={() => void saveCopy(session, project, path)}>
          <Icon name="download" />
          <span className="al-lbl">Save a copy…</span>
        </MenuItem>
      ) : reveal ? (
        <MenuItem onSelect={() => void reveal!(project, path).catch((e: unknown) => w.notice(why(e), { error: true }))}>
          <Icon name="external" />
          <span className="al-lbl">{REVEAL}</span>
        </MenuItem>
      ) : download ? (
        <MenuItem onSelect={() => void download!(session, project, path)}>
          <Icon name="download" />
          <span className="al-lbl">Download</span>
        </MenuItem>
      ) : null}
      <hr />
    </>
  )
}

/** An open file's own items: Open with…, keeping the preview, where its pane may go, and Close. */
export function FileItems({ file }: { file: number }): ReactNode {
  const { layout, files, actions } = useWin()
  const block = layout.main.find((t) => !isLone(t) && filesOf(t).includes(file))
  const f = files.get(file)
  return (
    <>
      {f ? <FileActs project={f.project} path={f.path} ask={{ id: f.id, generation: f.generation }} /> : null}
      {f?.preview ? (
        <MenuItem onSelect={() => actions.keepFile(file)}>
          <Icon name="pin" />
          <span className="al-lbl">Keep this tab</span>
        </MenuItem>
      ) : null}
      {block ? (
        <MenuItem onSelect={() => void actions.move({ kind: 'file', file }, afterTop(layout, block))}>
          <Icon name={PLACES.tab.icon} />
          <span className="al-lbl">{PLACES.tab.label}</span>
        </MenuItem>
      ) : null}
      <MenuItem onSelect={() => void actions.placeFile(file, 'overlay')}>
        <Icon name={PLACES.overlay.icon} />
        <span className="al-lbl">{PLACES.overlay.label}</span>
      </MenuItem>
      {DOCKS.map((where) => (
        <MenuItem key={where} onSelect={() => void actions.dock(`f${file}`, where)}>
          <Icon name={DOCK_ICON[where]} />
          <span className="al-lbl">Move to the {where} panel</span>
        </MenuItem>
      ))}
      <hr />
      <MenuItem danger command="closeTab" onSelect={() => actions.closeFile(file)}>
        <Icon name="close" />
        <span className="al-lbl">Close file</span>
      </MenuItem>
    </>
  )
}

/** Where a room's pane may go; `close`: with Close (its own menu in the room has none, its header does). */
export function RoomItems({ room, close = true }: { room: number; close?: boolean }): ReactNode {
  const { layout, actions } = useWin()
  const holds = (d: Top | Docked | Overlay) => roomsOf(d).includes(room)
  const top = layout.main.find(holds)
  const at: PagePlace | null = top && isLone(top) ? 'tab' : layout.right.some(holds) ? 'panel' : layout.overlays.some(holds) ? 'overlay' : null
  return (
    <>
      <PlaceItems item={{ kind: 'room', room }} at={at} block={top && !isLone(top) ? top : undefined} place={(k) => void actions.showRoom(room, k)} />
      {close ? (
        <>
          <hr />
          <MenuItem onSelect={() => actions.hideRoom(room)}>
            <Icon name="close" />
            <span className="al-lbl">Hide the room (its agents go on)</span>
          </MenuItem>
        </>
      ) : null}
    </>
  )
}
