// Where a page of the Browser is drawn: a host (a tab, a split's pane, a panel, an overlay) keeps a place for it, and
// the pages' frame layer draws the page and its controls over that place, so moving it does not load it again.

import { pagesOf } from '@agentloft/sdk/layout.ts'
import type { Layout, PageId } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { useWin } from '../context.ts'
import { giveFrameFocus } from '../plugins/frameFocus.ts'
import { FrameLayer, UNDER_ANY_DIALOG } from '../plugins/FrameLayer.tsx'
import { Hosts } from '../plugins/frames.ts'
import { Icon } from '../ui/kit.tsx'
import { pageName } from './names.ts'
import { PageFrame } from './PageFrame.tsx'
import './browser.css'

/** The window's places for pages: the plugin views have their own. */
export const PageHostsContext = createContext<Hosts>(new Hosts())

export function PagePlace({ page }: { page: PageId }): ReactNode {
  const hosts = useContext(PageHostsContext)
  const off = useRef<(() => void) | null>(null)
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      off.current?.()
      off.current = el ? hosts.set(page, el) : null
    },
    [hosts, page],
  )
  return <div className="vplace" ref={ref} />
}

/** The header of a page that has no tab of its own to name it: a split's pane, an overlay. */
export function PageHeader({ page, titleId, extra, onClose }: { page: PageId; titleId?: string | undefined; extra?: ReactNode; onClose?: () => void }): ReactNode {
  const { pages, guest, actions } = useWin()
  const name = pageName(pages.get(page), page)
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header line of buttons, not a form's fieldset
    <div className="fh" role="group" aria-label={titleId ? undefined : name} aria-labelledby={titleId}>
      <Icon name="browser" />
      <span className="t" id={titleId}>
        {name}
      </span>
      <span className="sp" />
      {extra}
      {guest ? null : (
        <button
          type="button"
          className="fx"
          aria-label={`Close ${name}`}
          title="Close the page"
          onClick={() => {
            onClose?.()
            actions.closePage(page)
          }}
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  )
}

export function PageHost({ page, header = false }: { page: PageId; header?: boolean }): ReactNode {
  return (
    <div className="pane view" data-page-host={page}>
      {header ? <PageHeader page={page} /> : null}
      <PagePlace page={page} />
    </div>
  )
}

/** The pages the window's own layer draws; an overlay's are in its dialog's layer. */
export function windowPages(l: Layout): PageId[] {
  return [...l.main.flatMap(pagesOf), ...[...l.left, ...l.right, ...l.bottom].flatMap(pagesOf)]
}

export function PageLayer({ pages, under = UNDER_ANY_DIALOG, className }: { pages: readonly PageId[]; under?: string; className?: string }): ReactNode {
  const hosts = useContext(PageHostsContext)
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set())
  return (
    <FrameLayer
      hosts={hosts}
      placements={pages}
      of="page"
      under={under}
      {...(className ? { className } : {})}
      onShown={(p, on) =>
        setShown((s) => {
          const n = new Set(s)
          if (on) n.add(p)
          else n.delete(p)
          return n
        })
      }
      frame={(p) => <PageFrame page={p} shown={shown.has(p)} />}
    />
  )
}

/** Gives a page the keys, as the person's act here: an empty one's address field, else the page. */
export function focusWebPage(page: PageId): void {
  const give = () => {
    const at = document.querySelector<HTMLElement>(`.vframe[data-page="${page}"]:not([hidden])`)
    const address = at?.querySelector<HTMLInputElement>('.addr input')
    const frame = at?.querySelector<HTMLElement>('iframe:not([hidden]), webview:not([hidden])')
    if (address && !address.value) address.focus()
    else if (frame) giveFrameFocus(frame)
    else address?.focus()
  }
  requestAnimationFrame(() => requestAnimationFrame(give))
}
