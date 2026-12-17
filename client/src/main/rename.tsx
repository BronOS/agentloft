// Renaming a tab in place: its title becomes an input in its tab of the tab row (a double click). Enter or leaving
// the field saves, Esc cancels; an empty title goes back to the program's own (the daemon does that).

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef } from 'react'
import { useWin } from '../context.ts'

export function TitleEditor({ tab, onDone }: { tab: TabInfo; onDone: () => void }) {
  const { actions } = useWin()
  const input = useRef<HTMLInputElement>(null)
  const finished = useRef(false)
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  const finish = (save: boolean) => {
    // Enter saves and then the field goes away, which blurs it: only the first counts.
    if (finished.current) return
    finished.current = true
    const title = input.current?.value.trim() ?? ''
    if (save && title !== tab.title)
      void actions.rename({ kind: 'terminal', terminal: tab.terminal }, title)
    onDone()
  }
  return (
    <input
      ref={input}
      className="title-edit"
      aria-label={`Rename ${tab.title}`}
      defaultValue={tab.title}
      maxLength={200}
      spellCheck={false}
      autoComplete="off"
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          finish(true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          finish(false)
        }
      }}
      onBlur={() => finish(true)}
    />
  )
}
