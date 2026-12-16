import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fontFamily } from '../terminal/fonts.ts'
import { FontRow } from './pages.tsx'

const installed = new Set(['Menlo', 'MesloLGS NF'])
vi.mock('../terminal/fonts.ts', async (real) => ({
  ...(await real<typeof import('../terminal/fonts.ts')>()),
  fontInstalled: (name: string) => installed.has(name.trim()),
}))

afterEach(cleanup)

function row(saved = 'Menlo') {
  const save = vi.fn()
  const r = render(<FontRow id="tf" saved={saved} save={save} />)
  return { save, input: screen.getByLabelText('Font') as HTMLInputElement, ...r }
}

describe('the terminal font', () => {
  it('takes any typed name, saved once on Enter', () => {
    const { save, input } = row()
    fireEvent.change(input, { target: { value: 'MesloLGS NF' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.blur(input)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('MesloLGS NF')
  })

  it('keeps the list as suggestions', () => {
    const { container } = row()
    const offered = [...container.querySelectorAll('datalist option')].map((o) => o.getAttribute('value'))
    expect(offered).toContain('JetBrains Mono')
    expect(offered).toContain('MesloLGS NF')
  })

  it('says when this computer does not have the font', () => {
    const { input } = row()
    expect(screen.queryByText(/Not installed on this computer/)).toBeNull()
    fireEvent.change(input, { target: { value: 'JetBrains Mono' } })
    expect(screen.getByText(/Not installed on this computer/)).toBeTruthy()
    expect(input.getAttribute('aria-invalid')).toBe('true')
  })

  it('an empty field puts the saved font back and saves nothing', () => {
    const { save, input } = row()
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.blur(input)
    expect(save).not.toHaveBeenCalled()
    expect(input.value).toBe('Menlo')
  })

  it('shows a font changed in another window', () => {
    const { input, rerender, save } = row()
    rerender(<FontRow id="tf" saved="Monaco" save={save} />)
    expect(input.value).toBe('Monaco')
  })
})

describe('fontFamily', () => {
  it('quotes the name before the fallbacks', () => {
    expect(fontFamily('MesloLGS NF')).toBe('"MesloLGS NF", ui-monospace, Menlo, Monaco, monospace')
    expect(fontFamily('a"b\\c')).toBe('"a\\"b\\\\c", ui-monospace, Menlo, Monaco, monospace')
  })
  it('falls back for a name with control characters, or none', () => {
    expect(fontFamily('x\ny')).toBe('ui-monospace, Menlo, Monaco, monospace')
    expect(fontFamily(' ')).toBe('ui-monospace, Menlo, Monaco, monospace')
  })
})
