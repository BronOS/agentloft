// Renaming a tab in place: its title becomes an input, in the tab list or the terminal's header. Enter or leaving
// the field saves, Esc cancels; an empty title goes back to the program's own (the daemon does that).

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef } from 'react'
import { useApp, why } from '../context.ts'
import { toast } from '../ui/toast.tsx'

export function TitleEditor({ tab, onDone }: { tab: TabInfo; onDone: () => void }) {
  const { session } = useApp()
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
      session.call('terminal.rename', { terminal: tab.terminal, title }).catch((e: unknown) => toast(`The tab was not renamed: ${why(e)}`, { error: true }))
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
