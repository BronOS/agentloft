// A menu: a `popover="auto"` list of `role=menuitem` buttons, opened by its trigger. The keys follow the mock-ups'
// kit: Enter, Space or ArrowDown open it with the first item focused; arrows, Home and End move; Tab and Esc close it
// and focus goes back to the trigger. Placed by CSS anchor positioning where the browser has it, else by script.
// A submenu is a popover inside its menu, right after its item, so opening it keeps the menu open: the pointer over its
// item, a click, Enter or → opens it; ← or Esc closes it alone and gives the focus back to its item.

import type { CommandId } from '@agentloft/sdk/commands.ts'
import { keyOf } from '@agentloft/sdk/keymap.ts'
import { where as here } from '../keys.ts'
import { Icon } from './kit.tsx'
import type { IconName } from './icons.ts'
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'

export type Place = 'down' | 'end' | 'up' | 'right'

export interface TriggerProps {
  ref: RefObject<HTMLButtonElement | null>
  'aria-haspopup': 'menu'
  'aria-expanded': boolean
  'aria-controls': string
  onClick: (e?: MouseEvent<HTMLButtonElement>) => void
  onPointerDown: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
}

const hasAnchor = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end')

function items(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('.al-mi:not([disabled])')].filter((i) => i.closest('.al-menu') === menu)
}

function place(trigger: HTMLElement, menu: HTMLElement, where: Place): void {
  const r = trigger.getBoundingClientRect()
  const m = menu.getBoundingClientRect()
  let left = where === 'right' ? r.right + 8 : where === 'end' ? r.right - m.width : r.left
  let top = where === 'right' ? r.top : where === 'up' ? r.top - m.height - 6 : r.bottom + 6
  left = Math.max(8, Math.min(left, innerWidth - m.width - 8))
  top = Math.max(8, Math.min(top, innerHeight - m.height - 8))
  Object.assign(menu.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
}

export function Menu({
  label,
  where = 'down',
  trigger,
  children,
  className,
}: {
  label: string
  where?: Place
  trigger: (props: TriggerProps) => ReactElement
  children: ReactNode
  className?: string
}) {
  const id = useId()
  const anchor = `--m${id.replace(/[^a-zA-Z0-9]/g, '')}`
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const byKeyboard = useRef(false)
  /** The menu was open when the trigger was pressed: the release light-dismisses it (the trigger is outside it), and
   * the click that follows must leave it closed, not open it again. */
  const openAtPress = useRef(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const menu = menuRef.current
    const trig = triggerRef.current
    if (!menu || !trig) return
    trig.style.setProperty('anchor-name', anchor)
    menu.style.setProperty('position-anchor', anchor)
    const onToggle = (e: Event) => {
      const isOpen = (e as ToggleEvent).newState === 'open'
      setOpen(isOpen)
      if (isOpen && !hasAnchor) place(trig, menu, where)
      if (!isOpen) byKeyboard.current = false
    }
    menu.addEventListener('toggle', onToggle)
    return () => menu.removeEventListener('toggle', onToggle)
  }, [anchor, where])

  // Its items are drawn only once it is open, so the first gets the focus then, not in the toggle above.
  useEffect(() => {
    if (open && byKeyboard.current && menuRef.current) items(menuRef.current)[0]?.focus()
    byKeyboard.current = false
  }, [open])

  const close = useCallback(() => {
    menuRef.current?.hidePopover()
    triggerRef.current?.focus()
  }, [])

  const props: TriggerProps = {
    ref: triggerRef,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    'aria-controls': id,
    onPointerDown: () => {
      openAtPress.current = menuRef.current?.matches(':popover-open') ?? false
    },
    onClick: (e) => {
      const menu = menuRef.current
      // A keyboard click (Enter or Space: no press, detail 0) toggles; a pointer's closes a menu open at its press.
      const wasOpen = e?.detail !== 0 && openAtPress.current
      openAtPress.current = false
      if (!menu) return
      if (!wasOpen) menu.togglePopover()
      else if (menu.matches(':popover-open')) menu.hidePopover()
    },
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') byKeyboard.current = true
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        byKeyboard.current = true
        const menu = menuRef.current
        if (!menu) return
        if (!menu.matches(':popover-open')) menu.showPopover()
        else items(menu)[0]?.focus()
      }
    },
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (menuRef.current) menuKeys(menuRef.current, e, close)
  }

  return (
    <>
      {trigger(props)}
      <div
        ref={menuRef}
        id={id}
        className={`al-menu${className ? ` ${className}` : ''}`}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={label}
        data-place={where === 'down' ? undefined : where}
        onKeyDown={onKeyDown}
        onPointerMove={focusUnderPointer}
        onClick={(e) => {
          const it = (e.target as HTMLElement).closest<HTMLElement>('.al-mi')
          if (it && it.dataset.keep === undefined) close()
        }}
      >
        {open ? children : null}
      </div>
    </>
  )
}

/** The keys inside an open menu: arrows, Home and End move; Esc closes it; Tab leaves it. */
function menuKeys(menu: HTMLElement, e: KeyboardEvent<HTMLDivElement>, close: () => void): void {
  const list = items(menu)
    const at = list.indexOf(document.activeElement as HTMLElement)
    let next: number | null = null
    if (e.key === 'ArrowDown') next = (at + 1) % list.length
    else if (e.key === 'ArrowUp') next = (at - 1 + list.length) % list.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = list.length - 1
    else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'Tab') menu.hidePopover()
    if (next !== null && list.length) {
      e.preventDefault()
      list[next]!.focus()
    }
}

/** A pointer over an item focuses it, so the keys and the pointer share one current item. */
function focusUnderPointer(e: PointerEvent<HTMLDivElement>): void {
  const it = (e.target as HTMLElement).closest<HTMLElement>('.al-mi')
  if (it && document.activeElement !== it) it.focus({ preventScroll: true })
}

/** Where a context menu opens: the pointer's place, and what gets focus back when it closes. */
export interface MenuAt {
  x: number
  y: number
  back: HTMLElement | null
}

/** A menu under an element, as the keys open it (Shift+F10, the menu key). */
export function menuUnder(el: HTMLElement): MenuAt {
  const r = el.getBoundingClientRect()
  return { x: r.left + 8, y: r.bottom, back: el }
}

/** Where a `contextmenu` event asks for a menu: at the pointer, or under the element when it came from the keyboard. */
export function menuAt(e: MouseEvent<HTMLElement>): MenuAt {
  const el = e.currentTarget
  if (e.clientX === 0 && e.clientY === 0) return menuUnder(el)
  return { x: e.clientX, y: e.clientY, back: el }
}

/**
 * Opens a context menu for a `contextmenu` event (the caller prevents the browser's own). WebKit, Safari and Chromium
 * off Windows fire it on the press, with the button still down; the menu then opens on the release, as a menu opened
 * before it would be closed at once by the release's popover light dismiss (WebKit does that; the press was outside
 * any popover). From the keys, or fired on the release, it opens now.
 */
export function openOnRelease(e: MouseEvent<HTMLElement>, open: (at: MenuAt) => void): void {
  const at = menuAt(e)
  if (e.buttons === 0) return open(at)
  const release = () => {
    removeEventListener('pointerup', release, true)
    removeEventListener('pointercancel', release, true)
    open(at)
  }
  addEventListener('pointerup', release, true)
  addEventListener('pointercancel', release, true)
}

/** The same menu as `Menu`, opened at a place (a right click) instead of from a trigger; first item focused. */
export function ContextMenu({ at, label, onClose, children }: { at: MenuAt | null; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const closed = useRef(onClose)
  useEffect(() => {
    closed.current = onClose
  })
  useEffect(() => {
    const menu = ref.current
    if (!menu || !at) return
    const onToggle = (e: Event) => {
      if ((e as ToggleEvent).newState === 'closed') closed.current()
    }
    menu.addEventListener('toggle', onToggle)
    if (!menu.matches(':popover-open')) menu.showPopover()
    const m = menu.getBoundingClientRect()
    const left = Math.max(8, Math.min(at.x, innerWidth - m.width - 8))
    const top = Math.max(8, Math.min(at.y, innerHeight - m.height - 8))
    Object.assign(menu.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
    items(menu)[0]?.focus()
    return () => menu.removeEventListener('toggle', onToggle)
  }, [at])
  const close = () => {
    ref.current?.hidePopover()
    at?.back?.focus()
  }
  if (!at) return null
  return (
    <div
      ref={ref}
      className="al-menu al-context"
      popover="auto"
      role="menu"
      tabIndex={-1}
      aria-label={label}
      onKeyDown={(e) => {
        // Opened inside another menu (a member's in ▾'s list): Esc closes this one alone.
        if (e.key === 'Escape') e.stopPropagation()
        menuKeys(e.currentTarget, e, close)
      }}
      onPointerMove={focusUnderPointer}
      onClick={(e) => {
        const it = (e.target as HTMLElement).closest<HTMLElement>('.al-mi')
        if (it && it.dataset.keep === undefined) close()
      }}
    >
      {children}
    </div>
  )
}

export function MenuItem({
  children,
  onSelect,
  danger,
  command,
  ...rest
}: { onSelect: () => void; danger?: boolean; command?: CommandId } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onSelect'>) {
  const key = command ? keyOf(command, here()) : null
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      {...rest}
      className={`al-mi${danger ? ' al-danger' : ''}${rest.className ? ` ${rest.className}` : ''}`}
      onClick={onSelect}
    >
      {children}
      {key ? <kbd className="al-hint al-key" aria-hidden="true">{key}</kbd> : null}
    </button>
  )
}

/** Places a submenu beside its item, on the other side when it would leave the window. */
function placeBeside(item: HTMLElement, menu: HTMLElement): void {
  const r = item.getBoundingClientRect()
  const m = menu.getBoundingClientRect()
  let left = r.right + 4
  if (left + m.width > innerWidth - 8) left = Math.max(8, r.left - m.width - 4)
  const top = Math.max(8, Math.min(r.top - 6, innerHeight - m.height - 8))
  Object.assign(menu.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
}

/**
 * An item that opens a submenu (Split ›, Group ›): it only opens it, it never runs a command itself. `label` is its name; the › after it
 * is drawn but hidden from assistive tech (aria-haspopup says it leads on).
 */
export function SubMenu({ label, icon, children }: { label: string; icon?: IconName; children: ReactNode }) {
  const id = useId()
  const item = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const focusFirst = useRef(false)

  useEffect(() => {
    const m = menu.current
    if (!m) return
    // Read the state itself, not the event's: a press on the item light-dismisses the submenu and the click opens it
    // again, and the browser may fold those toggles into one event.
    const onToggle = () => setOpen(m.matches(':popover-open'))
    m.addEventListener('toggle', onToggle)
    return () => m.removeEventListener('toggle', onToggle)
  }, [])
  // Placed and, when the keys opened it, its first item focused, once its items are drawn.
  useEffect(() => {
    const m = menu.current
    if (!open || !m || !item.current) return
    placeBeside(item.current, m)
    if (focusFirst.current) items(m)[0]?.focus()
    focusFirst.current = false
  }, [open])

  const show = (keys: boolean) => {
    const m = menu.current
    if (!m) return
    focusFirst.current = keys
    if (!m.matches(':popover-open')) m.showPopover()
    else if (keys) items(m)[0]?.focus()
    setOpen(true)
  }
  const hide = (back: boolean) => {
    if (back) item.current?.focus()
    menu.current?.hidePopover()
  }

  return (
    <>
      <button
        ref={item}
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="al-mi"
        data-keep=""
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={(e) => show(e.detail === 0)}
        onPointerEnter={() => show(false)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            e.stopPropagation()
            show(true)
          }
        }}
        onBlur={(e) => {
          // Another item of the menu took the focus (the pointer or the arrows): the submenu goes.
          const to = e.relatedTarget as Node | null
          if (to && !menu.current?.contains(to) && menu.current?.parentElement?.contains(to)) hide(false)
        }}
      >
        {icon ? <Icon name={icon} /> : null}
        <span className="al-lbl">{label}</span>
        <span className="al-key sub" aria-hidden="true">
          <Icon name="chevr" />
        </span>
      </button>
      <div
        ref={menu}
        id={id}
        className="al-menu al-context al-sub"
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={label}
        onKeyDown={(e) => {
          // Its own keys only: the menu it is in must not move or close too.
          e.stopPropagation()
          if (e.key === 'ArrowLeft' || e.key === 'Escape') {
            e.preventDefault()
            hide(true)
          } else if (e.key === 'Tab') {
            menu.current?.closest<HTMLElement>('.al-menu:not(.al-sub)')?.hidePopover()
          } else if (menu.current) {
            const list = items(menu.current)
            const at = list.indexOf(document.activeElement as HTMLElement)
            const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key]
            if (next !== undefined && list.length) {
              e.preventDefault()
              list[(next + list.length) % list.length]!.focus()
            }
          }
        }}
      >
        {open ? children : null}
      </div>
    </>
  )
}
