import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentEntryRow } from './AgentEntryRow.tsx'
import { readiness } from './readiness.ts'

afterEach(cleanup)

describe('an agent row in the + menu', () => {
  it('a ready row shows its hint and key', () => {
    render(<AgentEntryRow glyph="C" label="Claude Code" hint="Opus 5.5" keyText="⌘T" ready={readiness({ state: 'ready' }, true)} onSelect={() => {}} />)
    const row = screen.getByRole('menuitem')
    expect(row.textContent).toContain('Opus 5.5')
    expect(row.textContent).toContain('⌘T')
    expect(row.classList.contains('ag-held')).toBe(false)
  })

  it('a held row says why in place of its hint, and its name carries the reason', () => {
    render(<AgentEntryRow glyph="X" label="Codex" hint="GPT-6.2" keyText={null} ready={readiness({ state: 'notInstalled' }, true)} onSelect={() => {}} />)
    const row = screen.getByRole('menuitem', { name: /Codex.*not installed/ })
    expect(row.classList.contains('ag-held')).toBe(true)
    expect(row.textContent).not.toContain('GPT-6.2')
  })

  it('a row not approved yet carries New, and choosing it still calls back', () => {
    const onSelect = vi.fn()
    render(<AgentEntryRow glyph="K" label="Kite" hint="Kite" keyText={null} ready={readiness({ state: 'notApproved' }, false)} onSelect={onSelect} />)
    expect(screen.getByText('New')).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem'))
    expect(onSelect).toHaveBeenCalled()
  })
})
