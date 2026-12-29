// The tab row: one tab each for a plain tab, a split (◫, its panes side by side) and a group (❐, one member shown at
// a time), in the layout's order. A group's or split's tab has ▾, its member list. ✕ closes a tab; on a group or split
// it asks once and closes every member. A right click opens the tab's menu. Dragging a tab reorders whole tabs and
// nothing else: no drop makes a split or a group. A guest only looks: no ✕, no menus, no renaming, no dragging.

import { RoomSign, RoomSigns } from '../rooms/RoomSign.tsx'
import { keyOf, leafKey, panes } from '@agentloft/sdk/layout.ts'
import type { FileInfo, TabInfo, Top } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from 'react'
import { useApp, useHere, useWin } from '../context.ts'
import { whereIs } from '../files/names.ts'
import { navigate } from '../router.ts'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Icon } from '../ui/kit.tsx'
import { menuUnder, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import { createPending, dropMove, dropSpot, type Pending } from './drag.ts'
import { MemberList } from './MemberList.tsx'
import { TitleEditor } from './rename.tsx'
import { askGroup, itemOf, LeafMark, TabMenu } from './TabMenu.tsx'
import { ranLine } from './argv.ts'
import { focusedPane, isLone, leafOf, leaves, needsYou, rowItem, type RowItem, type Views } from './tabs.ts'
import { IsoShield } from '../agents/IsoMark.tsx'
import { openedByWords, TabMarks } from './TabMarks.tsx'
import { uncover } from './covered.ts'

/** The view's selection as React state: a component drawn from it draws again when it changes. */
export function useViewState(view: ClientView): Pick<ClientView, 'selected' | 'shown' | 'focused'> {
  useSyncExternalStore(
    (cb) => view.onChange(cb),
    () => `${view.selected}|${view.focused}|${JSON.stringify(view.shown)}`,
  )
  return { selected: view.selected, shown: view.shown, focused: view.focused }
}

/** The element id of a tab of the row, for the tab panel's `aria-labelledby`. */
export const tabId = (key: string) => `tab-${key}`

/** A drag of a tab: from where, and where it would land now (null: nowhere, the drop would do nothing). */
type Drag = { key: string; pointer: number; x0: number; moving: boolean; spot: number | null }

/** What the italics of a preview's name say. */
const PREVIEW = 'A preview: the next file you look at takes its place. Double-click it to keep it.'

/** How far the pointer goes before a press becomes a drag. */
const SLOP = 4

export function TabRow({ needs = needsYou, onOverflow }: { needs?: (tab: TabInfo) => boolean; onOverflow?: (over: boolean) => void }) {
  const { model } = useApp()
  const w = useWin()
  const { news, project, layout, tabs, views, pages, rooms, files, guest, actions, view } = w
  const here = useHere()
  const sel = useViewState(view)
  const [pending] = useState<Pending>(() => createPending())
  useSyncExternalStore(pending.onChange, () => pending)
  const rev = (project && model.layouts[project.id]?.rev) || 0
  const byKey = new Map(layout.main.map((t) => [keyOf(t), t]))
  const order = pending.order(layout.main.map(keyOf), rev).flatMap((k) => byKey.get(k) ?? [])
  const keys = order.map(keyOf)

  const row = useRef<HTMLDivElement>(null)
  const [drag, drawDrag] = useState<Drag | null>(null)
  /** The drag as the last event left it: on a busy machine a quick one is over before it is drawn. */
  const held = useRef<Drag | null>(null)
  const setDrag = useCallback((d: Drag | null) => {
    held.current = d
    drawDrag(d)
  }, [])
  /** A drag just ended: the click its release makes is not a pick. */
  const dragged = useRef(false)
  const [editing, setEditing] = useState<number | null>(null)
  const [menu, setMenu] = useState<{ key: string; at: MenuAt } | null>(null)

  const select = (top: Top) => {
    if (project) here.pick(project.id, focusedPane(top, sel))
  }

  // The selected tab stays in sight; the row says whether it overflows (the bar then shows the count of all tabs).
  useEffect(() => {
    if (sel.selected) document.getElementById(tabId(sel.selected))?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [sel.selected])
  const overflows = () => {
    const el = row.current
    if (el && onOverflow) onOverflow(el.scrollWidth > el.clientWidth + 1)
  }
  // After each draw (tabs come and go), and when the window changes size.
  useEffect(overflows)
  useEffect(() => {
    const el = row.current
    if (!el) return
    const ro = new ResizeObserver(() => overflows())
    ro.observe(el)
    return () => ro.disconnect()
  })

  // Esc cancels a drag, and the release after it does nothing.
  const pressed = drag !== null
  useEffect(() => {
    if (!pressed) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || !held.current?.moving) return
      e.preventDefault()
      e.stopPropagation()
      dragged.current = true
      setDrag(null)
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [pressed, setDrag])

  /** Where a pointer at (x, y) drops: a place in the row, or null when it is not over the row. */
  const spotAt = (x: number, y: number): number | null => {
    const el = row.current
    if (!el) return null
    const box = el.getBoundingClientRect()
    if (y < box.top - 8 || y > box.bottom + 8 || x < box.left - 24 || x > box.right + 24) return null
    const mids = [...el.querySelectorAll<HTMLElement>(':scope > .tw')].map((c) => {
      const r = c.getBoundingClientRect()
      return r.left + r.width / 2
    })
    return dropSpot(mids, x)
  }

  const reorder = (key: string, before: string | null) => {
    const top = byKey.get(key)
    if (!top) return
    const settle = pending.drop(keys, key, before)
    const target = before === null ? undefined : byKey.get(before)
    void actions.move(itemOf(top), { kind: 'tab', ...(target ? { before: itemOf(target) } : {}) }).then(settle)
  }

  const dragProps = (top: Top) =>
    guest
      ? {}
      : {
          onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
            if (e.button !== 0) return
            dragged.current = false
            e.currentTarget.setPointerCapture(e.pointerId)
            setDrag({ key: keyOf(top), pointer: e.pointerId, x0: e.clientX, moving: false, spot: null })
          },
          onPointerMove: (e: PointerEvent<HTMLButtonElement>) => {
            const d = held.current
            if (!d || d.pointer !== e.pointerId) return
            const moving = d.moving || Math.abs(e.clientX - d.x0) > SLOP
            if (!moving) return
            const at = spotAt(e.clientX, e.clientY)
            const spot = at !== null && dropMove(keys, d.key, at) ? at : null
            if (moving !== d.moving || spot !== d.spot) setDrag({ ...d, moving, spot })
          },
          onPointerUp: (e: PointerEvent<HTMLButtonElement>) => {
            const d = held.current
            if (!d || d.pointer !== e.pointerId) return
            setDrag(null)
            if (!d.moving) return
            dragged.current = true
            const at = spotAt(e.clientX, e.clientY)
            const move = at === null ? null : dropMove(keys, d.key, at)
            if (move) reorder(d.key, move.before)
          },
          onPointerCancel: () => setDrag(null),
        }

  const onRowKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const tabsEls = [...(row.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])]
    const i = tabsEls.indexOf(document.activeElement as HTMLElement)
    if (i < 0) return
    // ⌥⇧← and ⌥⇧→ move the tab along the row: the keyboard's way to drag.
    if (!guest && e.altKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault()
      const key = keys[i]!
      const to = e.key === 'ArrowLeft' ? i - 1 : i + 2
      if (to < 0 || to > keys.length) return
      reorder(key, keys[to] ?? null)
      return
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabsEls.length - 1 }[e.key]
    if (j === undefined) return
    e.preventDefault()
    const next = order[(j + order.length) % order.length]
    if (!next || !project) return
    // The arrows show the tab and keep the keys in the row, to go on along it; Enter or a click gives them.
    uncover(w.panelStore)
    const leaf = focusedPane(next, sel)
    const at = typeof leaf === 'number' ? { terminal: leaf } : 'view' in leaf ? { view: leaf.view } : 'page' in leaf ? { web: leaf.page } : 'room' in leaf ? { room: leaf.room } : { file: leaf.file }
    navigate(guest ? { page: 'guest', ...at } : { page: 'main', project: project.id, ...at })
    document.getElementById(tabId(keyOf(next)))?.focus()
  }

  const close = (top: Top) =>
    top.kind === 'pane' ? actions.close([top.terminal]) : top.kind === 'view' ? actions.closeView(top.placement) : top.kind === 'page' ? actions.closePage(top.page) : top.kind === 'room' ? actions.closeRoom(top.room) : top.kind === 'file' ? actions.closeFile(top.file) : askGroup({ kind: 'close', node: top.id })
  const menuTop = menu ? (byKey.get(menu.key) ?? null) : null

  return (
    <>
      <div
        ref={row}
        className={`tabrow${drag?.moving ? ' dragging' : ''}`}
        role="tablist"
        aria-label="Tabs"
        tabIndex={-1}
        onKeyDown={onRowKey}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && row.current) row.current.scrollLeft += e.deltaY
        }}
      >
        {order.map((top, i) => {
          const r = rowItem(top, { tabs, views, pages, rooms, files, view: sel }, needs)
          const key = r.key
          const selected = sel.selected === key
          const lone = top.kind === 'pane' ? tabs.get(top.terminal) : undefined
          const file = top.kind === 'file' ? files.get(top.file) : undefined
          const isNew = leaves(top).some((l) => news.has(leafKey(l)))
          const marker =
            drag?.moving && drag.spot !== null ? (drag.spot === i ? ' drop-before' : drag.spot === order.length && i === order.length - 1 ? ' drop-after' : '') : ''
          return (
            <div
              key={key}
              className={`tw${isLone(top) ? '' : ' multi'}${drag?.moving && drag.key === key ? ' lifted' : ''}${marker}`}
              role="presentation"
              data-key={key}
            >
              {lone && editing === lone.terminal ? (
                <div className="tab editing" id={tabId(key)} role="tab" aria-selected={selected}>
                  <TabMark top={top} row={r} tabs={tabs} sel={sel} />
                  <TitleEditor
                    tab={lone}
                    onDone={() => {
                      setEditing(null)
                      if (sel.focused !== null) focusTerminal(sel.focused)
                    }}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className={`tab${lone && lone.terminal === here.fresh ? ' fresh' : ''}${file?.preview ? ' preview' : ''}`}
                  role="tab"
                  id={tabId(key)}
                  aria-selected={selected}
                  aria-controls="centre-panel"
                  tabIndex={selected ? 0 : -1}
                  data-terminal={lone?.terminal}
                  title={tooltip(top, r, lone, guest, views, tabs, file, file && whereIs(file.path, model.plugins).whole)}
                  {...(r.kind === 'split' || r.kind === 'group' ? { 'aria-description': description(top, r) } : file?.preview ? { 'aria-description': PREVIEW } : {})}
                  onClick={(e) => {
                    // Enter on a tab is no drag's release (`detail` 0): not every release makes a click.
                    if (dragged.current && e.detail !== 0) {
                      dragged.current = false
                      return
                    }
                    select(top)
                  }}
                  onDoubleClick={guest ? undefined : lone ? () => setEditing(lone.terminal) : file?.preview ? () => actions.keepFile(file.id) : undefined}
                  onContextMenu={
                    guest
                      ? undefined
                      : (e) => {
                          // As in a browser's tab strip, the menu does not pick the tab: the keys stay where they are.
                          e.preventDefault()
                          e.currentTarget.focus()
                          openOnRelease(e, (at) => setMenu({ key, at }))
                        }
                  }
                  onKeyDown={(e) => {
                    // Shift+F10 and the menu key open the tab's menu, as a right click does: not every browser turns
                    // them into a `contextmenu` (WebKit does not).
                    if (!guest && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu')) {
                      e.preventDefault()
                      setMenu({ key, at: menuUnder(e.currentTarget) })
                      return
                    }
                    // ⌥↓ opens a group's or split's member list.
                    if (e.altKey && !e.shiftKey && e.key === 'ArrowDown' && !isLone(top)) {
                      e.preventDefault()
                      e.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.caret')?.click()
                    }
                  }}
                  // A middle click closes the tab, as in a browser; its press would otherwise start autoscroll.
                  onMouseDown={guest ? undefined : (e) => e.button === 1 && e.preventDefault()}
                  onAuxClick={
                    guest
                      ? undefined
                      : (e) => {
                          if (e.button !== 1) return
                          e.preventDefault()
                          close(top)
                        }
                  }
                  {...dragProps(top)}
                >
                  <TabMark top={top} row={r} tabs={tabs} sel={sel} />
                  <span className="lbl">
                    {r.text}
                    {r.also ?? ''}
                  </span>
                  {isNew ? <span className="al-badge">new</span> : null}
                  {lone ? <IsoShield tab={lone} /> : null}
                  {lone ? <RoomSign terminal={lone.terminal} /> : <RoomSigns terminals={panes(top)} />}
                  {top.kind === 'view' && views.get(top.placement)?.badge ? (
                    <span className="al-badge al-quiet" aria-label={`${views.get(top.placement)?.badge} new`}>
                      {views.get(top.placement)?.badge}
                    </span>
                  ) : null}
                </button>
              )}
              {isLone(top) ? null : <MemberList top={top} row={r} />}
              {guest ? null : (
                <button
                  type="button"
                  className="x"
                  tabIndex={-1}
                  aria-label={`Close ${r.text}`}
                  title={top.kind === 'pane' ? 'Close: ends the program' : top.kind === 'view' ? 'Close the view' : top.kind === 'page' ? 'Close the page' : top.kind === 'room' ? 'Close the room: asks first' : top.kind === 'file' ? 'Close the file' : `Close all ${r.count} tabs: asks first`}
                  onClick={(e) => {
                    e.stopPropagation()
                    close(top)
                  }}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          )
        })}
      </div>
      <TabMenu
        top={menuTop}
        leaf={menuTop ? focusedPane(menuTop, sel) : null}
        at={menu?.at ?? null}
        onClose={() => setMenu(null)}
      />
    </>
  )
}

/** The mark before a tab's name: ❐ and the shown member's status for a group, ◫ for a split, a tab's status. */
function TabMark({ top, tabs, sel }: { top: Top; row: RowItem; tabs: ReadonlyMap<number, TabInfo>; sel: Pick<ClientView, 'shown' | 'focused'> }) {
  if (top.kind === 'split') return <Icon name="split" />
  const pane = isLone(top) ? leafOf(top) : focusedPane(top, sel)
  if (typeof pane !== 'number') return <LeafMark leaf={pane} />
  const t = tabs.get(pane)
  return (
    <>
      {top.kind === 'group' ? <Icon name="stack" /> : null}
      {t ? <TabMarks tab={t} /> : null}
    </>
  )
}

/** A group's or split's tab told in words: what it is, how many it holds, what it shows, who needs the person. */
function description(top: Top, r: RowItem): string {
  const what = top.kind === 'group' ? 'Tab group' : 'Split'
  const many = `${r.count} ${top.kind === 'group' ? 'tabs' : 'panes'}`
  const needs = r.needs.length ? ` ${r.needs.join(', ')} ${r.needs.length > 1 ? 'need' : 'needs'} you.` : ''
  return `${what} “${r.text}”, ${many}.${needs}`
}

function tooltip(top: Top, r: RowItem, lone: TabInfo | undefined, guest: boolean, views: Views, tabs: ReadonlyMap<number, TabInfo>, file?: FileInfo, where?: string): string {
  const more = guest ? '' : ' Right-click for more.'
  if (top.kind === 'view') return `${r.text}, a view from ${views.get(top.placement)?.pluginName ?? 'a plugin'}.${more}`
  if (top.kind === 'page') return `${r.text}, a page.${more}`
  if (top.kind === 'room') return `${r.text}, a room.${more}`
  if (top.kind === 'file') {
    const by = file?.openedBy == null ? undefined : tabs.get(file.openedBy)?.title
    return `${where || r.text}, a file.${by ? ` Opened by ${by}.` : ''}${file?.preview ? ` ${PREVIEW}` : ''}${more}`
  }
  if (top.kind !== 'pane') return `${description(top, r)}${more}`
  // The owner sees a command's whole line; a guest never gets the arguments, only what kind of tab it is.
  const line = !lone ? '' : lone.argv && !guest ? ` · ${ranLine(lone.argv)}` : ` · ${lone.kind}`
  // An agent another agent opened says so: its mark is drawn only.
  const by = lone ? openedByWords(lone, (t) => tabs.get(t)) : null
  return `${r.text}${line}.${by ? ` ${by}.` : ''}${more}`
}

