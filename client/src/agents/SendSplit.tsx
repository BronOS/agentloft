// A view's own "Send to" button in core's header, when its plugin set a default: the main part sends the backend's
// text to that default (the view's tab, or a new tab of an agent), ▾ opens the picker for another. With the default
// tab gone, the main part opens the picker with nothing checked: a press never sends somewhere the person did not see.

import type { SendTo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useState, type ReactNode } from 'react'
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
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- two buttons that act as one, not a form's fieldset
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
  )
}
