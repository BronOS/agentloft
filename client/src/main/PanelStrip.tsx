// A panel's strip at the window's edge (ADR 0053): a button for each thing in the panel, pressed while it is on show.
// It stays while the panel is hidden or has no room (ADR 0054), and says what a hidden thing wants: its status, "needs you", what is new. At the
// sides the buttons are icons and a click shows or hides; at the bottom they have names and a ✕, a click switches, and +
// opens more. Dragging moves one (stripDrag.ts), and so do ⌥⇧ with an arrow and its menu.

import type { Zone } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { useHere, useWin } from '../context.ts'
import { focus } from '../terminal/focus.ts'
import { HAS_HINTS } from '../ui/hints.ts'
import { Icon, Status } from '../ui/kit.tsx'
import { ContextMenu, menuUnder, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import { entryLaunch } from './entries.ts'
import { PlusMenu } from './PlusMenu.tsx'
import { inSight } from './panelStore.ts'
import { leafOfKey } from './shown.ts'
import { scroller, startDrag } from './stripDrag.ts'
import { closeThing, step, ThingItems, ThingMark, thingOf, type MoveThing, type Thing } from './things.tsx'

/** The + at the end of the bottom strip, among the buttons' keys. */
const PLUS = '+'

/** The browser moves the focus with the arrows by itself. */
const HAS_FOCUSGROUP = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype

/** `onDrag`: one is picked up; null: let go. */
export function PanelStrip({ side, onDrag, move }: { side: Zone; onDrag(key: string | null): void; move: MoveThing }): ReactNode {
  const w = useWin()
  const { project, panels, panelStore, actions, view, ask } = w
  const here = useHere()
  const id = useId()
  const panel = panels.sides[side]
  const flat = side === 'bottom' || panels.phone
  // The bottom's buttons have a name each and a ✕; a phone has room for the icons only.
  const named = side === 'bottom' && !panels.phone
  const bar = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{ key: string; at: MenuAt } | null>(null)
  /** The button Tab comes to: the last one that had the focus, else the first. */
  const [stop, setStop] = useState<string | null>(null)
  /** The click that ends a drag does nothing. */
  const dragged = useRef(false)
  if (!project || !panelStore || !panel.keys.length) return null

  const shown = inSight(panels, side)
  const things = panel.keys.map((k) => thingOf(w, k))
  const stops = side === 'bottom' ? [...panel.keys, PLUS] : panel.keys
  const first = stop !== null && stops.includes(stop) ? stop : stops[0]!

  const click = (e: MouseEvent<HTMLButtonElement>, key: string) => {
    if (dragged.current && e.detail !== 0) {
      dragged.current = false
      return
    }
    if ((e.target as Element).closest('.cx')) return closeThing(actions, key)
    const leaf = leafOfKey(key)
    if (shown.includes(key)) {
      panelStore.hide(key)
      // Clicked away with the keys in it: they go back to the tab on show. From the keyboard the focus stays here.
      if (e.detail !== 0 && typeof leaf === 'number' && focus.terminal === leaf && here.tab) {
        view.show(here.tab.terminal)
        focus.take(here.tab.terminal)
      }
      return
    }
    panelStore.show(key, e.shiftKey)
    if (typeof leaf !== 'number') return
    view.show(leaf)
    focus.take(leaf)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const key = (e.target as HTMLElement).closest<HTMLElement>('[data-stop]')?.dataset.stop
    if (key === undefined) return
    const by = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key] as -1 | 1 | undefined
    if (key !== PLUS) {
      // ⌥⇧ and an arrow move it along the strip: the keyboard's way to drag.
      if (e.altKey && e.shiftKey && by) {
        e.preventDefault()
        const to = step(panel.keys, key, by)
        return to ? move(key, side, to.before) : undefined
      }
      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
        e.preventDefault()
        return setMenu({ key, at: menuUnder(e.target as HTMLElement) })
      }
      if (e.key === 'Delete') {
        e.preventDefault()
        return closeThing(actions, key)
      }
    }
    if (HAS_FOCUSGROUP || e.altKey || e.ctrlKey || e.metaKey) return
    // Only along the strip: across it, ↓ on + opens its menu.
    const along = by && (flat ? e.key === 'ArrowLeft' || e.key === 'ArrowRight' : e.key === 'ArrowUp' || e.key === 'ArrowDown')
    const i = stops.indexOf(key)
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? stops.length - 1 : along ? (i + by + stops.length) % stops.length : null
    if (to === null) return
    e.preventDefault()
    bar.current?.querySelector<HTMLElement>(`[data-stop="${stops[to]}"]`)?.focus()
  }
  const hint = (key: string, text: string, off = false) => (off ? {} : HAS_HINTS ? { interestfor: `${id}${key}` } : { title: text })
  const tab = (key: string) => (HAS_FOCUSGROUP ? {} : { tabIndex: key === first ? 0 : -1 })
  const said = (t: Thing) => [t.name, ...t.words, ...(panels.news.has(t.key) ? ['new'] : [])].join(', ')
  const PLUS_NAME = 'New terminal here'

  return (
    <>
      <div
        ref={bar}
        className={`pstrip ${side}`}
        data-side={side}
        role="toolbar"
        aria-label={`In the ${side} panel`}
        tabIndex={-1}
        aria-orientation={flat ? 'horizontal' : 'vertical'}
        {...(HAS_FOCUSGROUP ? { focusgroup: flat ? 'toolbar wrap inline' : 'toolbar wrap block' } : {})}
        onKeyDown={onKeyDown}
        onFocus={(e) => setStop(e.target.dataset.stop ?? null)}
        onWheel={(e) => {
          const row = bar.current && scroller(bar.current)
          if (flat && row && Math.abs(e.deltaY) > Math.abs(e.deltaX)) row.scrollLeft += e.deltaY
        }}
      >
        {things.map((t) => (
          <button
            key={t.key}
            type="button"
            className="psb"
            data-key={t.key}
            data-stop={t.key}
            aria-pressed={shown.includes(t.key)}
            aria-label={said(t)}
            aria-keyshortcuts={`Delete ${flat ? 'Alt+Shift+ArrowLeft Alt+Shift+ArrowRight' : 'Alt+Shift+ArrowUp Alt+Shift+ArrowDown'}`}
            {...hint(t.key, said(t), menu?.key === t.key)}
            {...tab(t.key)}
            onClick={(e) => click(e, t.key)}
            onContextMenu={(e) => {
              e.preventDefault()
              e.currentTarget.focus()
              openOnRelease(e, (at) => setMenu({ key: t.key, at }))
            }}
            // A middle click closes it, as in the tab row; its press would otherwise start autoscroll.
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              closeThing(actions, t.key)
            }}
            onPointerDown={(e) => {
              dragged.current = false
              startDrag(e, {
                lift: () => {
                  dragged.current = true
                  onDrag(t.key)
                },
                stays: (d) => panelStore.stays(t.key, d.to, d.before),
                done: (d) => {
                  onDrag(null)
                  if (d) void actions.dock(t.key, d.to, d.before)
                  // The press took the focus off the terminal with the keys: a drag is no reason to lose them.
                  if (focus.terminal !== null) focus.take(focus.terminal)
                },
              })
            }}
          >
            <span className="mk" aria-hidden="true">
              <ThingMark thing={t} />
            </span>
            {named ? (
              <span className="nm" aria-hidden="true">
                {t.name}
              </span>
            ) : null}
            {t.status ? <Status st={t.status.st} label={t.status.label} /> : null}
            {t.count || panels.news.has(t.key) ? (
              <span className={`al-badge${panels.news.has(t.key) ? '' : ' al-quiet'}`} aria-hidden="true">
                {t.count ?? 'new'}
              </span>
            ) : null}
            {named ? (
              <span className="cx" aria-hidden="true">
                <Icon name="close" />
              </span>
            ) : null}
          </button>
        ))}
        {side === 'bottom' ? (
          <PlusMenu
            project={project}
            label={PLUS_NAME}
            side="bottom"
            trigger={(t) => (
              <button type="button" className="psb add" data-stop={PLUS} aria-label={PLUS_NAME} {...hint(PLUS, PLUS_NAME, t['aria-expanded'])} {...tab(PLUS)} {...t}>
                <Icon name="plus" />
              </button>
            )}
            onOpen={(e) => void actions.openIn('bottom', entryLaunch(e), e.launch.kind === 'shell' ? undefined : e.label)}
            onLaunch={(launch, title) => void actions.openIn('bottom', launch, title)}
            onCommand={() => ask({ kind: 'command', side: 'bottom' })}
            onPage={() => void actions.openPage('bottom')}
          />
        ) : null}
      </div>
      {HAS_HINTS
        ? [...things.map((t) => [t.key, said(t)] as const), ...(side === 'bottom' ? [[PLUS, PLUS_NAME] as const] : [])].map(([key, text]) => (
            <div key={key} id={`${id}${key}`} className={`ptip${flat ? ' flat' : ''}`} popover="hint">
              {text}
            </div>
          ))
        : null}
      <ContextMenu at={menu && panel.keys.includes(menu.key) ? menu.at : null} label={`${menu ? thingOf(w, menu.key).name : ''}: panel`} onClose={() => setMenu(null)}>
        {menu ? <ThingItems thing={thingOf(w, menu.key)} move={move} /> : null}
      </ContextMenu>
    </>
  )
}
