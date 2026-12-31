// An agent entry in the + menu. A row that cannot start as it is stays in its place and says why in place of its
// hint; choosing it opens the way out, which the caller picks from its readiness.

import type { ReactNode } from 'react'
import { MenuItem } from '../ui/menu.tsx'
import { AgentMark, Icon } from '../ui/kit.tsx'
import type { Readiness } from './readiness.ts'
import './agents.css'

export function AgentEntryRow({
  glyph,
  label,
  hint,
  keyText,
  ready,
  onSelect,
}: {
  glyph: string
  label: string
  hint: string
  keyText: string | null
  ready: Readiness
  onSelect: () => void
}): ReactNode {
  return (
    <MenuItem
      className={ready.way === 'install' ? 'ag-held ag-need' : ready.held ? 'ag-held' : undefined}
      {...(ready.way === 'install' ? { 'aria-label': `${label}, not installed. Install…` } : {})}
      onSelect={onSelect}
    >
      <AgentMark glyph={glyph} />
      <span className="al-lbl">{label}</span>
      {ready.fresh ? <span className="al-chip ag-new">New</span> : null}
      {ready.held ? (
        <span className="al-hint" data-icon={ready.icon ?? undefined}>
          {ready.icon ? <Icon name={ready.icon} /> : null}
          {ready.held}
        </span>
      ) : hint ? (
        <span className="al-hint">{hint}</span>
      ) : null}
      {keyText ? <span className="al-key">{keyText}</span> : null}
    </MenuItem>
  )
}
