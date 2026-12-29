// The frame layer: one at the window's root, a second inside the overlay dialog. It draws each plugin frame over the
// place its host keeps for it, and never moves a frame in the DOM: frames are added at the end and taken away, never
// reordered, so a page keeps its state when its view is split, docked or moved to another tab group. A frame whose
// host is out of sight (another tab is selected) stays loaded but hidden and inert, up to six of them (`frames.ts`).

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { nextMounts, type Hosts, type Mounts, type PlacementId } from './frames.ts'

export interface FrameLayerProps {
  hosts: Hosts
  /** The placements this window may draw (those in its layout or its overlay stack). */
  placements: readonly PlacementId[]
  /** The frame of one placement: what the layer positions. */
  frame: (placement: PlacementId) => ReactNode
  /** A frame's size changed (or it was shown): the page hears its new size. */
  onSize?: (placement: PlacementId, width: number, height: number) => void
  /** A frame was shown or hidden in this window. */
  onShown?: (placement: PlacementId, shown: boolean) => void
  /** What its frames are: plugin views, or the Browser's pages, numbered apart. */
  of?: 'placement' | 'page'
  /** The open file a frame shows, if it shows one. */
  fileOf?: (placement: PlacementId) => number | undefined
  /** The core dialogs this layer sits under: while one is open, every frame in it is inert. The window's layer sits
   * under every dialog, the overlay's under all but its own. */
  under?: string
  className?: string
}

/** The window's layer: under every open dialog, the overlay's included. */
export const UNDER_ANY_DIALOG = 'dialog[open]'
/** The overlay's layer: under every core dialog but the overlay itself. */
export const UNDER_CORE_DIALOGS = 'dialog[open]:not([data-overlay])'

/** Whether one of these dialogs is open; follows dialogs opening and closing anywhere in the page. */
function useCovered(selector: string): boolean {
  return useSyncExternalStore(
    (l) => {
      const mo = new MutationObserver(l)
      mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
      return () => mo.disconnect()
    },
    () => document.querySelector(selector) !== null,
  )
}

/** Where a frame goes: over its host's place, or out of sight with its last size. */
function place(el: HTMLElement, host: HTMLElement | null): { width: number; height: number } | null {
  if (host === null) {
    el.hidden = true
    el.inert = true
    return null
  }
  const r = host.getBoundingClientRect()
  // None for a layer over the window. One that lies in an area that scrolls goes along with it, and is cut by it.
  const within = el.offsetParent?.getBoundingClientRect()
  // A place in an area that scrolls is cut to that area: the page never covers what is around it.
  const c = within ? undefined : host.closest('[data-frame-clip]')?.getBoundingClientRect()
  el.style.clipPath = c
    ? `inset(${Math.max(0, c.top - r.top)}px ${Math.max(0, r.right - c.right)}px ${Math.max(0, r.bottom - c.bottom)}px ${Math.max(0, c.left - r.left)}px)`
    : ''
  el.hidden = false
  el.inert = false
  el.style.left = `${r.left - (within?.left ?? 0)}px`
  el.style.top = `${r.top - (within?.top ?? 0)}px`
  el.style.width = `${r.width}px`
  el.style.height = `${r.height}px`
  // A panel over the centre covers the centre's pages, and has its own over it.
  el.classList.toggle('over', host.closest('.panel.over') !== null)
  // The page lies over its card, so the card's round corners would not cut it.
  el.style.borderRadius = getComputedStyle(host).borderRadius
  return { width: Math.round(r.width), height: Math.round(r.height) }
}

export function FrameLayer({ hosts, placements, frame, onSize, onShown, under = UNDER_ANY_DIALOG, className, of = 'placement', fileOf }: FrameLayerProps): ReactNode {
  // A page is never over core's own dialogs, and cannot reach the keys or the pointer under one.
  const covered = useCovered(under)
  // Which hosts have a place: changes when a tab is selected, a view is split, docked or moved.
  const version = useSyncExternalStore(
    (l) => hosts.subscribe(l),
    () => hosts.version,
  )
  // Derived from the hosts and the placements, kept between draws: adjusted while drawing when either changed.
  const key = `${version}|${placements.join(',')}`
  const [mounts, setMounts] = useState<Mounts & { key: string }>({ recent: [], order: [], key: '' })
  let m = mounts
  if (m.key !== key) {
    m = { ...nextMounts(m, hosts.shown(), new Set(placements)), key }
    setMounts(m)
  }
  const keep = new Set(m.order)

  const els = useRef(new Map<PlacementId, HTMLDivElement>())
  const sizes = useRef(new Map<PlacementId, string>())
  const wasShown = useRef(new Set<PlacementId>())

  const measure = () => {
    for (const [p, el] of els.current) {
      if (!keep.has(p)) {
        // Let go: its page is gone with it.
        els.current.delete(p)
        sizes.current.delete(p)
        wasShown.current.delete(p)
        continue
      }
      const size = place(el, hosts.get(p))
      const dims = size ? `${size.width}x${size.height}` : ''
      if (size && sizes.current.get(p) !== dims) {
        sizes.current.set(p, dims)
        onSize?.(p, size.width, size.height)
      }
      const now = size !== null
      if (now !== wasShown.current.has(p)) {
        if (now) wasShown.current.add(p)
        else wasShown.current.delete(p)
        onShown?.(p, now)
      }
    }
  }
  // After every draw of the window: a host may have moved without changing its size.
  useLayoutEffect(measure)
  useEffect(() => {
    const ro = new ResizeObserver(() => measure())
    for (const p of keep) {
      const h = hosts.get(p)
      if (h) ro.observe(h)
    }
    const onResize = () => measure()
    addEventListener('resize', onResize)
    // A host in an area that scrolls moves with it: any scroll, caught on its way down.
    addEventListener('scroll', onResize, { capture: true, passive: true })
    return () => {
      ro.disconnect()
      removeEventListener('resize', onResize)
      removeEventListener('scroll', onResize, { capture: true })
    }
  })

  return (
    <div className={`frame-layer${className ? ` ${className}` : ''}`} inert={covered}>
      {m.order.map((p) => (
        <div
          key={p}
          className="vframe"
          {...{ [`data-${of}`]: p }}
          data-file={fileOf?.(p)}
          hidden
          ref={(el) => {
            if (el) els.current.set(p, el)
          }}
        >
          {frame(p)}
        </div>
      ))}
    </div>
  )
}
