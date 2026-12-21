// A view's own "Send to" button in core's header, when its plugin set a default: the main part sends the backend's
// text to that default (the view's tab, or a new tab of an agent), ▾ opens the picker for another. With the default
// tab gone, the main part opens the picker with nothing checked: a press never sends somewhere the person did not see.

import type { SendTo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AgentMark, Icon } from '../ui/kit.tsx'
import { SendSplit } from './SendHost.tsx'
import { nameOf } from './SendPanel.tsx'
import './agents.css'

export function SendSplitButton({ sendTo, placement, plugin }: { sendTo: SendTo; placement: number; plugin: string }): ReactNode {
  const split = useContext(SendSplit)
  const [busy, setBusy] = useState(false)
  if (!split) return null
  const tab = 'terminal' in sendTo ? (split.targets.find((t) => t.terminal === sendTo.terminal) ?? null) : null
  const kind = 'newTab' in sendTo ? (split.kinds.find((k) => k.agent === sendTo.newTab.agent) ?? null) : null
  const newLabel = 'newTab' in sendTo ? (kind?.label ?? sendTo.newTab.agent) : ''
  const gone = 'terminal' in sendTo && !tab
  const words = tab ? `Send to ${nameOf(split.targets, tab)}` : gone ? 'Send to…' : `Send to a new ${newLabel} tab`
  const mark = tab?.mark ?? (gone ? null : (kind?.mark ?? newLabel.slice(0, 1).toUpperCase()))
  const title = gone ? 'This view’s tab is closed: pick where to send' : `${words} (${tab ? 'this view’s tab' : 'the default of this view'}); ▾ for another`
  const onMain = () => {
    if (busy) return
    if (gone) return split.pick(placement, plugin, sendTo)
    setBusy(true)
    void split.press(placement, plugin, sendTo).finally(() => setBusy(false))
  }
  return (
    <>
    {sendTo.typed !== undefined ? <LineCaption line={sendTo.typed} /> : null}
    {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- two buttons that act as one, not a form's fieldset */}
    <div className="splitb" role="group" aria-label="Send the view’s text" data-placement={placement}>
      <button type="button" className="al-primary main" title={title} aria-disabled={busy || undefined} onClick={onMain}>
        <Icon name="send" />
        {mark ? <AgentMark glyph={mark} /> : null}
        <span className="lbl">{words}</span>
      </button>
      <button
        type="button"
        className="al-primary more"
        aria-label="Choose where to send"
        aria-haspopup="dialog"
        title="Choose where to send"
        aria-disabled={busy || undefined}
        onClick={() => !busy && split.pick(placement, plugin, sendTo)}
      >
        <Icon name="chev" />
      </button>
    </div>
    </>
  )
}

const hasAnchor = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end')

/**
 * The line a press types after the text, beside the button: 'Sends with: "…"'. Cut to fit the header, with the cut in
 * sight (an ellipsis before the closing quote); a click opens the whole line under it. The press carries this line.
 */
function LineCaption({ line }: { line: string }): ReactNode {
  const id = useId()
  const anchor = `--sw${id.replace(/[^a-zA-Z0-9]/g, '')}`
  const button = useRef<HTMLButtonElement>(null)
  const full = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  /** Open when the button was pressed: the press light-dismisses it, and the click must leave it closed. */
  const openAtPress = useRef(false)
  useEffect(() => {
    const b = button.current
    const f = full.current
    if (!b || !f) return
    b.style.setProperty('anchor-name', anchor)
    f.style.setProperty('position-anchor', anchor)
    const onToggle = (e: Event) => {
      const now = (e as ToggleEvent).newState === 'open'
      setOpen(now)
      if (now && !hasAnchor) under(b, f)
    }
    f.addEventListener('toggle', onToggle)
    return () => f.removeEventListener('toggle', onToggle)
  }, [anchor])
  useEffect(() => {
    const f = full.current
    if (!f || typeof f.showPopover !== 'function') return
    const shown = f.matches(':popover-open')
    if (open && !shown) f.showPopover()
    else if (!open && shown) f.hidePopover()
  }, [open])
  return (
    <>
      <button
        ref={button}
        type="button"
        className="sendwith"
        // The visible words, whole: the cut is only drawn.
        aria-label={`Sends with: “${line}”`}
        aria-expanded={open}
        aria-controls={id}
        onPointerDown={() => (openAtPress.current = open)}
        onClick={() => {
          const was = openAtPress.current
          openAtPress.current = false
          setOpen(!(open || was))
        }}
      >
        Sends with: “<span className="ln">{line}</span>”
      </button>
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a note on the button beside it, not an aside */}
      <div ref={full} id={id} popover="auto" role="note" aria-label="The line Send to types" className="al-menu sendwith-full">
        {line}
      </div>
    </>
  )
}

/** Without CSS anchor positioning: the whole line under its caption, kept in the window. */
function under(b: HTMLElement, f: HTMLElement): void {
  const r = b.getBoundingClientRect()
  const m = f.getBoundingClientRect()
  const left = Math.max(8, Math.min(r.left, innerWidth - m.width - 8))
  const top = Math.max(8, Math.min(r.bottom + 6, innerHeight - m.height - 8))
  Object.assign(f.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
}
