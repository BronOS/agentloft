// The centre card: its head is the row of tabs (TabLine.tsx), and under it the selected one, drawn as one terminal, a split
// of panes, or a group's shown member alone; or what to do when there is none. On a phone the card is only what is under the
// tabs: the same elements, with the card's look on another one. A lone terminal has no header (its tab is its title); each pane of a split
// has the frame header and a click chooses it. The lines between panes move, and their sizes are this window's own.
// Also the keys that act on panes: split right or down, focus the pane beside, and move a pane along its split.

import { keyOf, leafKey, neighbour, panes, topOf, topOfFile, topOfPage, topOfRoom, topOfView, type Side } from '@agentloft/sdk/layout.ts'
import type { CommandHandlers, TabCommand } from '@agentloft/sdk/commands.ts'
import type { Item, Leaf, Split } from '@agentloft/sdk/protocol.gen.ts'
import { Fragment, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react'
import { useApp, useHere, useWin, why, type Win } from '../context.ts'
import { navigate } from '../router.ts'
import { HoverButtons } from '../plugins/ActionButtons.tsx'
import { focusPage, ViewHost } from '../plugins/ViewHost.tsx'
import { focusTerminal, TerminalView } from '../terminal/TerminalView.tsx'
import { ContextMenu, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import { Notice, SecondsUntil } from '../ui/kit.tsx'
import { Frame } from './Frame.tsx'
import { moveInSplit } from './moveInSplit.ts'
import { sizesFor, type Sizes } from './sizes.ts'
import { Splitter } from './Splitter.tsx'
import { OwnItems, onEqualize } from './TabMenu.tsx'
import { TabLine } from './TabLine.tsx'
import { tabId, useViewState } from './TabRow.tsx'
import { isLone, itemName, label, viewName } from './tabs.ts'
import { uncover } from './covered.ts'
import { focusWebPage, PageHost } from '../browser/PageHost.tsx'
import { pageName } from '../browser/names.ts'
import { FilePane } from '../files/FilePane.tsx'
import { fileWithKeys, focusFile } from '../files/keys.ts'
import { fileName } from '../files/names.ts'
import { roomName } from '../rooms/names.ts'
import { focusRoom, RoomHeader, RoomPane, roomWithKeys } from '../rooms/RoomPane.tsx'
import { IsoChip } from '../agents/IsoMark.tsx'
import { PaneNotes } from '../agents/PaneNotes.tsx'
import { noAgentYet } from '../agents/install/state.ts'
import { lazyPart } from '../ui/lazyPart.tsx'
import { useAgents, useNotNow } from './agents.ts'

const Question = lazyPart(
  () => import('../agents/install/Question.tsx').then((m) => m.Question),
  // Not loaded: the empty project as it is without it.
  ({ onLater }) => {
    useEffect(onLater, [onLater])
    return null
  },
)

type SplitNode = { kind: 'split' } & Split

/** Whether an item holds the pane of this key. */
const holds = (i: Item, key: string): boolean => (i.kind === 'split' ? i.children.some((c) => holds(c, key)) : keyOf(i) === key)

/** Shows a terminal of the tab row as a person's pick: its tab, member and pane, with the keys. */
export function goTo(w: Pick<Win, 'project' | 'guest' | 'panelStore'>, terminal: number): void {
  if (!w.project) return
  uncover(w.panelStore)
  navigate(w.guest ? { page: 'guest', terminal } : { page: 'main', project: w.project.id, terminal })
  focusTerminal(terminal)
}

/** Shows a view of the tab row as a person's pick, with the keys in its page. */
export function goToView(w: Pick<Win, 'project' | 'guest' | 'panelStore'>, view: number): void {
  if (!w.project) return
  uncover(w.panelStore)
  navigate(w.guest ? { page: 'guest', view } : { page: 'main', project: w.project.id, view })
  focusPage(view)
}

/** Shows a page of the tab row as a person's pick, with the keys in it. */
export function goToPage(w: Pick<Win, 'project' | 'guest' | 'panelStore'>, page: number): void {
  if (!w.project) return
  uncover(w.panelStore)
  navigate(w.guest ? { page: 'guest', web: page } : { page: 'main', project: w.project.id, web: page })
  focusWebPage(page)
}

/** Shows a room of the tab row as a person's pick, with the keys in it. */
export function goToRoom(w: Pick<Win, 'project' | 'panelStore'>, room: number): void {
  if (!w.project) return
  uncover(w.panelStore)
  navigate({ page: 'main', project: w.project.id, room })
  focusRoom(room)
}

/** Shows an open file of the tab row as a person's pick, with the keys in it. */
function goToFile(w: Pick<Win, 'project' | 'guest' | 'panelStore'>, file: number): void {
  if (!w.project) return
  uncover(w.panelStore)
  navigate(w.guest ? { page: 'guest', file } : { page: 'main', project: w.project.id, file })
  focusFile(file)
}

/** The page of the Browser that holds the keys now: in it, or in its controls. */
function pageWithKeys(): number | null {
  const p = document.activeElement?.closest<HTMLElement>('.vframe[data-page]')?.dataset.page
  return p === undefined ? null : Number(p)
}

/** The view whose page holds the keys now, if one of the window's does. */
function viewWithKeys(): number | null {
  const at = document.activeElement
  const p = at instanceof HTMLIFrameElement ? at.closest<HTMLElement>('.vframe[data-placement]')?.dataset.placement : undefined
  return p === undefined ? null : Number(p)
}

/** The keys that act on the panes of the tab on show. */
export function paneCommands(w: Win): Pick<CommandHandlers, Extract<TabCommand, `split${string}` | `focus${string}` | `move${string}`>> {
  const focused = () => {
    const t = w.view.focused
    return t !== null && topOf(w.layout, t) ? t : null
  }
  const split = (side: 'right' | 'down') => () => {
    const t = focused()
    if (t !== null) void w.actions.open({ kind: 'shell' }, { place: { kind: 'beside', pane: t, side } })
  }
  // A view's page holding the keys is the pane they move from (its page sends the app's keys on); else the terminal.
  const from = (): Leaf | null => {
    const v = viewWithKeys()
    if (v !== null && topOfView(w.layout, v)) return { view: v }
    const p = pageWithKeys()
    if (p !== null && topOfPage(w.layout, p)) return { page: p }
    const r = roomWithKeys()
    if (r !== null && topOfRoom(w.layout, r)) return { room: r }
    const f = fileWithKeys()
    if (f !== null && topOfFile(w.layout, f)) return { file: f }
    return focused()
  }
  const move = (side: Side) => () => {
    const f = from()
    const top = f === null ? null : typeof f === 'number' ? topOf(w.layout, f) : 'view' in f ? topOfView(w.layout, f.view) : 'page' in f ? topOfPage(w.layout, f.page) : 'room' in f ? topOfRoom(w.layout, f.room) : topOfFile(w.layout, f.file)
    if (f === null || !top || isLone(top)) return
    // A group draws its shown member: the panes beside are in it.
    const key = leafKey(f)
    const drawn = top.kind === 'group' ? top.members.find((m) => holds(m, key)) : top
    const next = drawn ? neighbour(drawn, f, side) : null
    if (next === null) return
    if (typeof next === 'number') goTo(w, next)
    else if ('view' in next) goToView(w, next.view)
    else if ('page' in next) goToPage(w, next.page)
    else if ('room' in next) goToRoom(w, next.room)
    else goToFile(w, next.file)
  }
  const along = (side: Side) => () => {
    const f = from()
    const m = f === null ? null : moveInSplit(w.layout, f, side)
    if (m) void w.actions.move(m.item, m.to)
  }
  if (w.guest) return { splitRight: null, splitDown: null, focusLeft: null, focusRight: null, focusUp: null, focusDown: null, moveLeft: null, moveRight: null, moveUp: null, moveDown: null }
  return {
    splitRight: split('right'),
    splitDown: split('down'),
    focusLeft: move('left'),
    focusRight: move('right'),
    focusUp: move('up'),
    focusDown: move('down'),
    moveLeft: along('left'),
    moveRight: along('right'),
    moveUp: along('up'),
    moveDown: along('down'),
  }
}

/** A split's sizes in this window: each child's share of its split, by `split/child`; even when never moved. */
function useSplitSizes(project: string | null): { sizes: Sizes | null; version: number; bump(): void } {
  const sizes = useMemo(() => (project ? sizesFor(project) : null), [project])
  const [version, setVersion] = useState(0)
  return { sizes, version, bump: () => setVersion((v) => v + 1) }
}

export function Centre() {
  const { session } = useApp()
  const { project, guest, actions, ask, notice, layout, tabs, views, pages, rooms, files, view, panels } = useWin()
  const sel = useViewState(view)
  const agents = useAgents()
  const none = !guest && noAgentYet(agents)
  const notNow = useNotNow()
  /** What the person last said to the question here: over what the computer keeps. */
  const [asks, setAsks] = useState<boolean | null>(null)
  const later = useCallback(() => setAsks(false), [])
  const status = useSyncExternalStore(session.subscribe, session.getView).status
  const top = layout.main.find((t) => keyOf(t) === sel.selected) ?? null
  // A group draws its shown member alone, as a plain tab, a view or a split.
  const drawn: Item | null = !top
    ? null
    : top.kind === 'group'
      ? (top.members.find((m) => keyOf(m) === sel.shown[top.id]) ?? top.members[0] ?? null)
      : top
  const focusedTab = sel.focused !== null ? tabs.get(sel.focused) : undefined
  const { sizes, bump } = useSplitSizes(project?.id ?? null)
  useEffect(
    () =>
      onEqualize((node) => {
        const s = top && top.kind === 'split' ? top : drawn?.kind === 'split' ? drawn : null
        if (!sizes || !s) return
        const even = (n: SplitNode) => {
          for (const c of n.children) {
            sizes.set(`${n.id}/${key(c)}`, 1 / n.children.length)
            if (c.kind === 'split') even(c)
          }
        }
        if (s.id === node) even(s)
        bump()
      }),
    [sizes, top, drawn, bump],
  )
  const [menu, setMenu] = useState<{ terminal: number; at: MenuAt } | null>(null)

  // The card is named for the terminal on show (the chosen pane of the tab), or the view that is the tab.
  const mainLabel =
    drawn?.kind === 'view'
      ? viewName(views.get(drawn.placement), drawn.placement)
      : drawn?.kind === 'page'
        ? pageName(pages.get(drawn.page), drawn.page)
      : drawn?.kind === 'room'
        ? roomName(rooms.get(drawn.room))
      : drawn?.kind === 'file'
        ? fileName(files.get(drawn.file))
      : focusedTab && top && panes(top).includes(focusedTab.terminal)
        ? label(focusedTab)
        : 'Terminal'

  return (
    <main className={panels.phone ? 'centre' : 'centre card'} aria-label={mainLabel}>
      <TabLine />
      <div className={panels.phone ? 'cbody card' : 'cbody'}>
        {status.kind === 'reconnecting' ? (
          <div className="reconnecting">
            <Notice
              tone="warn"
              title="Reconnecting to agentloft…"
              actions={[{ label: 'Try now', primary: true, onClick: () => session.retryNow() }]}
            >
              {guest ? '' : 'Typing is paused until it is back: keys typed now are not sent. '}The next try is in{' '}
              <SecondsUntil key={status.at} at={status.at} /> s.
            </Notice>
          </div>
        ) : null}
        {!project ? (
          <div className="al-empty">
            <b>No project open</b>
            <span>{guest ? 'Nothing is shared with you right now.' : 'Open a folder to start.'}</span>
            {guest ? null : (
              <button type="button" className="al-primary" onClick={() => ask({ kind: 'openProject' })}>
                Open a project
              </button>
            )}
          </div>
        ) : (!drawn || !sel.selected) && none && agents && (asks ?? !notNow) ? (
          <Suspense fallback={null}>
            <Question
              project={project}
              agents={agents}
              onLater={later}
              onNotNow={() => {
                later()
                notice('You can install an agent later from the + menu or in Settings, Agents')
                session.call('agents.notNow', {}).catch((e: unknown) => notice(`It asks again next time: ${why(e)}`, { error: true }))
              }}
            />
          </Suspense>
        ) : !drawn || !sel.selected ? (
          <div className="al-empty">
            <b>No tabs in this project</b>
            <span>{guest ? 'The host has not shared a tab yet.' : 'Start a shell or a command.'}</span>
            {guest ? null : (
              <button type="button" className="al-primary" onClick={() => void actions.open({ kind: 'shell' })}>
                New shell
              </button>
            )}
            {none ? (
              <button type="button" className="al-ghost" onClick={() => setAsks(true)}>
                Install an agent…
              </button>
            ) : null}
          </div>
        ) : (
          <div className="view" role="tabpanel" id="centre-panel" aria-labelledby={tabId(sel.selected)}>
            {drawn.kind === 'pane' ? (
              <Pane terminal={drawn.terminal} lone />
            ) : drawn.kind === 'view' ? (
              <ViewHost placement={drawn.placement} />
            ) : drawn.kind === 'page' ? (
              <PageHost page={drawn.page} />
            ) : drawn.kind === 'room' ? (
              <RoomPane key={drawn.room} room={drawn.room} />
            ) : drawn.kind === 'file' ? (
              <FilePane key={drawn.file} file={drawn.file} />
            ) : (
              <SplitView
                split={drawn}
                sizes={sizes}
                bump={bump}
                focused={sel.focused}
                onMenu={(terminal, at) => setMenu({ terminal, at })}
              />
            )}
          </div>
        )}
      </div>
      {top && menu && !guest ? (
        <ContextMenu at={menu.at} label={`${tabs.get(menu.terminal)?.title ?? 'Pane'}: pane`} onClose={() => setMenu(null)}>
          <div className="al-menu-cap">{tabs.get(menu.terminal)?.title}</div>
          <OwnItems terminal={menu.terminal} top={top} />
        </ContextMenu>
      ) : null}
    </main>
  )
}

const key = keyOf

/** A split's panes and the lines between them; a split inside it lays out across. */
function SplitView(p: {
  split: SplitNode
  sizes: Sizes | null
  bump: () => void
  focused: number | null
  onMenu: (terminal: number, at: MenuAt) => void
}): ReactNode {
  const { split, sizes, bump, focused, onMenu } = p
  const n = split.children.length
  const share = (c: Item) => sizes?.get(`${split.id}/${key(c)}`, 1 / n) ?? 1 / n
  const shares = split.children.map(share)
  const total = shares.reduce((a, b) => a + b, 0) || 1
  const parts = shares.map((s) => s / total)
  /** The line after child `i`: where it sits along the whole split, and moving it shares the two children's room. */
  const lineAt = (i: number) => parts.slice(0, i + 1).reduce((a, b) => a + b, 0)
  const moveLine = (i: number) => (at: number) => {
    if (!sizes) return
    const start = parts.slice(0, i).reduce((a, b) => a + b, 0)
    const pair = parts[i]! + parts[i + 1]!
    const min = Math.min(0.05, pair / 4)
    const mine = Math.min(pair - min, Math.max(min, at - start))
    sizes.set(`${split.id}/${key(split.children[i]!)}`, mine)
    sizes.set(`${split.id}/${key(split.children[i + 1]!)}`, pair - mine)
    for (const [k, c] of split.children.entries()) if (k !== i && k !== i + 1) sizes.set(`${split.id}/${key(c)}`, parts[k]!)
    bump()
  }
  const { tabs, views, pages, rooms, files } = useWin()
  const name = (i: Item) =>
    i.kind === 'split' ? 'the split' : i.kind === 'pane' ? (tabs.get(i.terminal)?.title ?? 'pane') : itemName(i, tabs, views, pages, rooms, files)
  return (
    <div className="split" data-axis={split.axis}>
      {split.children.map((c, i) => (
        <Fragment key={key(c)}>
          {i > 0 ? (
            <Splitter
              axis={split.axis}
              at={lineAt(i - 1)}
              set={moveLine(i - 1)}
              reset={(lineAt(i - 1) - parts[i - 1]! + lineAt(i)) / 2}
              label={`Resize ${name(split.children[i - 1]!)} and ${name(c)}`}
            />
          ) : null}
          <div className="cell" style={{ flexGrow: parts[i], flexBasis: 0 }}>
            {c.kind === 'split' ? (
              <SplitView split={c} sizes={sizes} bump={bump} focused={focused} onMenu={onMenu} />
            ) : c.kind === 'view' ? (
              <ViewHost placement={c.placement} />
            ) : c.kind === 'page' ? (
              <PageHost page={c.page} header />
            ) : c.kind === 'room' ? (
              <div className="pane view">
                <RoomHeader room={c.room} />
                <RoomPane room={c.room} titled={false} />
              </div>
            ) : c.kind === 'file' ? (
              <FilePane key={c.file} file={c.file} held="cell" />
            ) : (
              <Pane terminal={c.terminal} focused={c.terminal === focused} onMenu={onMenu} />
            )}
          </div>
        </Fragment>
      ))}
    </div>
  )
}

/** One terminal: alone (no header), or a pane of a split with its frame header. */
function Pane({
  terminal,
  lone = false,
  focused = false,
  onMenu,
}: {
  terminal: number
  lone?: boolean
  focused?: boolean
  onMenu?: (terminal: number, at: MenuAt) => void
}): ReactNode {
  const { session, look } = useApp()
  const w = useWin()
  const { tabs, guest, actions, project, view } = w
  const here = useHere()
  const tab = tabs.get(terminal)
  if (!tab) return <div className="cpane" />
  const term = (
    <TerminalView
      // A lone tab keeps one view while the person goes from tab to tab, as the window always did.
      key={lone ? 'lone' : terminal}
      session={session}
      tab={tab}
      owner={!guest}
      look={look}
      folder={project?.folder ?? null}
      active
      {...(guest ? {} : { onClose: (t: typeof tab) => actions.close([t.terminal]), onPath: (path: string, line?: number) => actions.openPath(tab.project, path, line) })}
    />
  )
  const buttons = guest ? null : <HoverButtons terminal={terminal} title={label(tab)} />
  if (lone)
    return (
      <div className="cpane lone" data-terminal={terminal}>
        {tab.agent?.isolated && !guest ? (
          <div className="tstrip-row">
            <IsoChip tab={tab} />
          </div>
        ) : null}
        {project ? <PaneNotes tab={tab} project={project.id} /> : null}
        {term}
        {buttons}
      </div>
    )
  const choose = () => {
    if (view.focused !== terminal && project) here.pick(project.id, terminal)
  }
  return (
    // A click anywhere in the pane chooses it; the terminal inside takes the keys by itself.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={`cpane${focused ? ' focus' : ''}`}
      data-terminal={terminal}
      onMouseDown={choose}
      onContextMenu={
        guest || !onMenu
          ? undefined
          : (e: MouseEvent<HTMLDivElement>) => {
              if (!(e.target as HTMLElement).closest('.fh')) return
              e.preventDefault()
              choose()
              openOnRelease(e, (at) => onMenu(terminal, at))
            }
      }
    >
      <Frame tab={tab}>
        {project ? <PaneNotes tab={tab} project={project.id} /> : null}
        <div className="pane-term">{term}</div>
      </Frame>
      {buttons}
    </div>
  )
}
