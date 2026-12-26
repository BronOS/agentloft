import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { own } from '../own.ts'
import { Appearance } from './pages.tsx'
import { finds as matches, PAGES } from './Settings.tsx'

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

const field = (name: string) => screen.getByRole('spinbutton', { name }) as HTMLInputElement
const type = (name: string, value: string) => act(async () => void (fireEvent.change(field(name), { target: { value } }), fireEvent.blur(field(name))))

describe('Panels', () => {
  it('make room for the agent, 720 by 300 pixels, unless switched off', async () => {
    renderInApp(<Appearance />)
    const on = screen.getByRole('switch', { name: 'Panels make room for the agent' })
    expect([on.getAttribute('aria-checked'), field('The agent’s least width').value, field('The agent’s least height').value]).toEqual(['true', '720', '300'])
    await act(async () => fireEvent.click(on))
    expect(own().panelsMakeRoom).toBe(false)
    expect(field('The agent’s least width').disabled).toBe(true)
  })

  it('a size out of its range is brought to the nearest end; none at all changes nothing', async () => {
    renderInApp(<Appearance />)
    await type('The agent’s least width', '100')
    await type('The agent’s least height', '5000')
    expect([own().centreWidth, own().centreHeight]).toEqual([400, 1200])
    await type('The agent’s least width', '')
    expect([own().centreWidth, field('The agent’s least width').value]).toEqual([400, '400'])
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

  it('finds "Ask before closing a tab" by the words a person types', () => {
    for (const q of ['close', 'close tab', 'tab closing', 'ask before', 'Closing A']) expect(matches('Ask before closing a tab', q), q).toBe(true)
    for (const q of ['close font', 'quit']) expect(matches('Ask before closing a tab', q), q).toBe(false)
  })
})
