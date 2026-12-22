// A view's own "Send to" button in core's header, when its plugin set a default: the main part sends the backend's
// text to that default (the view's tab, or a new tab of an agent), ▾ opens the picker for another. With the default
// tab gone, the main part opens the picker with nothing checked: a press never sends somewhere the person did not see.

import type { SendTo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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

/**
 * The line a press types after the text, beside the button: 'Sends with: "…"', whole and never cut, wrapping to at
 * most two lines (a declared line is at most 100 characters). Its narrowest is set so that two lines always hold it;
 * the header's other words give way first. The press carries this line.
 */
function LineCaption({ line }: { line: string }): ReactNode {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (el) el.style.minWidth = `${twoLines(el, `Sends with: “${line}”`)}px`
  }, [line])
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a note on the button beside it, not an aside
    <span ref={ref} className="sendwith" role="note" aria-label="The line Send to types after the text">
      Sends with: “{line}”
    </span>
  )
}

/** The narrowest width at which `text` fits in two lines in `el`'s font: the best place to break it, measured. Without
 * a canvas (tests), by characters, each as wide as a capital M. */
function twoLines(el: HTMLElement, text: string): number {
  const style = getComputedStyle(el)
  const pad = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) + 2
  const words = text.split(' ')
  const ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext?.('2d') : null
  const em = parseFloat(style.fontSize) || 11
  if (ctx) ctx.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  const w = (t: string) => (ctx ? ctx.measureText(t).width : t.length * em)
  let best = w(text)
  for (let k = 1; k < words.length; k++) best = Math.min(best, Math.max(w(words.slice(0, k).join(' ')), w(words.slice(k).join(' '))))
  return Math.ceil(best) + pad
}
