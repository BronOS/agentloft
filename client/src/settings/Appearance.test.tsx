import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { own } from '../own.ts'
import { Appearance } from './pages.tsx'
import { PAGES } from './Settings.tsx'

afterEach(cleanup)

const side = () => screen.getByRole('combobox', { name: 'Close button' }) as HTMLSelectElement

describe('Close button', () => {
  it('Left or Right, Left by default, and keeps the one picked', async () => {
    renderInApp(<Appearance />)
    expect([...side().options].map((o) => [o.value, o.textContent])).toEqual([
      ['left', 'Left'],
      ['right', 'Right'],
    ])
    expect(side().value).toBe('left')
    await act(async () => fireEvent.change(side(), { target: { value: 'right' } }))
    expect(own().closeButton).toBe('right')
  })

  it('shows the saved choice, and goes back to Left', async () => {
    renderInApp(<Appearance />, { own: { closeButton: 'right' } })
    expect(side().value).toBe('right')
    await act(async () => fireEvent.change(side(), { target: { value: 'left' } }))
    expect(own().closeButton).toBe('left')
  })
})

describe('Overlays', () => {
  it('five overlay sizes', async () => {
    renderInApp(<Appearance />)
    const group = screen.getByRole('group', { name: 'Overlay size' })
    const radios = [...group.querySelectorAll('input[type=radio]')] as HTMLInputElement[]
    expect(radios.map((r) => r.parentElement?.textContent)).toEqual(['100%', '90%', '80%', '70%', '60%'])
    expect(radios.find((r) => r.checked)?.parentElement?.textContent).toBe('90%')
    await act(async () => fireEvent.click(radios[4]!))
    expect(own().overlaySize).toBe(60)
  })
})

describe('the search', () => {
  it('finds every row of Appearance by its label ("Size" twice: the overlay\'s is "Overlay size")', () => {
    renderInApp(<Appearance />)
    const finds = PAGES.find((p) => p.id === 'appearance')!.finds
    const labels = [...document.querySelectorAll('label[for]')].map((l) => l.textContent?.trim() ?? '').filter((l) => l && l !== 'Size')
    expect(labels).toContain('Close button')
    expect(labels.filter((l) => !finds.includes(l))).toEqual([])
  })
})
