// A browser's frame for a page of the Browser: two frames. The outer one is the daemon's empty `/page-frame`, whose
// policy allows frames of the web; this window's own policy does not, so that a plugin's page, framed here too, cannot
// go to another site with what it shows. The inner one is the page, in a sandbox.

import { giveFrameFocus } from '../plugins/frameFocus.ts'
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** What a page may do. Never `allow-top-navigation`: it would take this window with it. */
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads'
const ALLOW = 'fullscreen; autoplay; clipboard-write'

/** `load`: which load this is; each is a new frame, since the same address again must load again. */
export function WebFrame({ url, load, name, hidden, onLoad }: { url: string; load: string; name: string; hidden: boolean; onLoad: () => void }): ReactNode {
  const [body, setBody] = useState<HTMLElement | null>(null)
  return (
    // oxlint-disable-next-line react/iframe-missing-sandbox -- agentloft's own empty page, without a script; the page in it has one
    <iframe
      src="/page-frame"
      title={name}
      allow={ALLOW}
      hidden={hidden}
      onLoad={(e) => {
        const doc = e.currentTarget.contentDocument
        if (!doc) return
        doc.body.style.margin = '0'
        setBody(doc.body)
      }}
    >
      {body
        ? createPortal(
            <iframe
              key={load}
              src={url}
              title={name}
              sandbox={SANDBOX}
              allow={ALLOW}
              style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', border: 0 }}
              onLoad={onLoad}
            />,
            body,
          )
        : null}
    </iframe>
  )
}

/** Gives the keys to a page: the window's own move into its frame, then into the page inside it. */
export function giveWebFocus(frame: HTMLElement): void {
  giveFrameFocus(frame)
  if (frame instanceof HTMLIFrameElement) frame.contentDocument?.querySelector('iframe')?.focus()
}
