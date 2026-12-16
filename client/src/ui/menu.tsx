// A menu: a `popover="auto"` list of `role=menuitem` buttons, opened by its trigger. The keys follow the mock-ups'
// kit: Enter, Space or ArrowDown open it with the first item focused; arrows, Home and End move; Tab and Esc close it
// and focus goes back to the trigger. Placed by CSS anchor positioning where the browser has it, else by script.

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
  onClick: () => void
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
      if (isOpen && byKeyboard.current) items(menu)[0]?.focus()
      byKeyboard.current = false
    }
    menu.addEventListener('toggle', onToggle)
    return () => menu.removeEventListener('toggle', onToggle)
  }, [anchor, where])

  const close = useCallback(() => {
    menuRef.current?.hidePopover()
    triggerRef.current?.focus()
  }, [])

  const props: TriggerProps = {
    ref: triggerRef,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    'aria-controls': id,
    onClick: () => menuRef.current?.togglePopover(),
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
          if (it && !it.dataset.keep) close()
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

/** Where a `contextmenu` event asks for a menu: at the pointer, or under the element when it came from the keyboard. */
export function menuAt(e: MouseEvent<HTMLElement>): MenuAt {
  const el = e.currentTarget
  if (e.clientX === 0 && e.clientY === 0) {
    const r = el.getBoundingClientRect()
    return { x: r.left + 8, y: r.bottom, back: el }
  }
  return { x: e.clientX, y: e.clientY, back: el }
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
    menu.showPopover()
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
      onKeyDown={(e) => menuKeys(e.currentTarget, e, close)}
      onPointerMove={focusUnderPointer}
      onClick={(e) => {
        const it = (e.target as HTMLElement).closest<HTMLElement>('.al-mi')
        if (it && !it.dataset.keep) close()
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
  ...rest
}: { onSelect: () => void; danger?: boolean } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onSelect'>) {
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
    </button>
  )
}
