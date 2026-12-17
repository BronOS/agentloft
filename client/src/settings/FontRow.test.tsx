import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fontFamily } from '../terminal/fonts.ts'
import { FontRow } from './pages.tsx'
import { listFonts, useSystemFonts, type Fonts } from './system-fonts.ts'

afterEach(cleanup)

// The system's own JetBrains Mono is the built-in font: listed once, as the built-in one.
const ready: Fonts = { state: 'ready', families: ['JetBrains Mono', 'Menlo', 'MesloLGS NF', 'Monaco'] }
const BUILT = 'JetBrains Mono (built in)'

function row(saved: string, fonts: Fonts = ready) {
  const save = vi.fn()
  const r = render(<FontRow id="tf" saved={saved} fonts={fonts} save={save} />)
  const select = screen.getByLabelText('Font') as HTMLSelectElement
  const options = () => [...select.options].map((o) => o.textContent)
  return { save, select, options, ...r }
}

describe('the terminal font menu', () => {
  it('lists the built-in font first, then the fonts this computer has, and saves the one picked', () => {
    const { save, select, options } = row('Menlo')
    expect(options()).toEqual([BUILT, 'Menlo', 'MesloLGS NF', 'Monaco'])
    expect(select.value).toBe('Menlo')
    fireEvent.change(select, { target: { value: 'MesloLGS NF' } })
    expect(save).toHaveBeenCalledWith('MesloLGS NF')
    expect(screen.queryByText(/Not installed/)).toBeNull()
  })

  it('the built-in font is never missing, whatever the computer has', () => {
    const { select, options } = row('JetBrains Mono', { state: 'ready', families: ['Menlo'] })
    expect(options()).toEqual([BUILT, 'Menlo'])
    expect(select.value).toBe('JetBrains Mono')
    expect(screen.queryByText(/Not installed/)).toBeNull()
  })

  it('a saved font this computer lacks comes first, marked', () => {
    const { select, options } = row('Fira Code')
    expect(options()).toEqual(['Fira Code (not installed)', BUILT, 'Menlo', 'MesloLGS NF', 'Monaco'])
    expect(select.value).toBe('Fira Code')
    expect(screen.getByText('Not installed on this computer.')).toBeTruthy()
    expect(select.getAttribute('aria-invalid')).toBe('true')
  })

  it('waits for the list, and says when it cannot be had', () => {
    const loading = row('Menlo', { state: 'loading' })
    expect(loading.select.disabled).toBe(true)
    expect(loading.options()).toEqual(['Menlo', BUILT])
    expect(screen.queryByText(/Not installed/)).toBeNull()
    cleanup()
    const failed = row('Menlo', { state: 'failed' })
    expect(failed.select.disabled).toBe(true)
    expect(screen.getByText('The fonts on this computer could not be listed.')).toBeTruthy()
  })

  it('asks the daemon for system.fonts', async () => {
    const call = vi.fn(() => Promise.resolve({ families: ['Menlo'] }))
    expect(await listFonts({ call } as never)).toEqual(['Menlo'])
    expect(call).toHaveBeenCalledWith('system.fonts', {})
    // Not connected yet: it asks once the connection is there.
    let connected: ((c: unknown) => void) | undefined
    const session = { call, client: null, onClient: (l: (c: unknown) => void) => ((connected = l), () => {}) }
    const { result } = renderHook(() => useSystemFonts(session as never))
    expect(result.current).toEqual({ state: 'loading' })
    connected!({})
    await waitFor(() => expect(result.current).toEqual({ state: 'ready', families: ['Menlo'] }))
  })
})

describe('fontFamily', () => {
  it('quotes the name before the fallbacks', () => {
    expect(fontFamily('MesloLGS NF')).toBe('"MesloLGS NF", "JetBrains Mono", ui-monospace, Menlo, Monaco, monospace')
    expect(fontFamily('0xProto Nerd Font')).toBe('"0xProto Nerd Font", "JetBrains Mono", ui-monospace, Menlo, Monaco, monospace')
    expect(fontFamily('a"b\\c')).toBe('"a\\"b\\\\c", "JetBrains Mono", ui-monospace, Menlo, Monaco, monospace')
  })
  it('falls back for a name with control characters, or none', () => {
    expect(fontFamily('x\ny')).toBe('"JetBrains Mono", ui-monospace, Menlo, Monaco, monospace')
    expect(fontFamily(' ')).toBe('"JetBrains Mono", ui-monospace, Menlo, Monaco, monospace')
  })
})
