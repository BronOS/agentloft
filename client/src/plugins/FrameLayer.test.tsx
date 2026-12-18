import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { FrameLayer, UNDER_CORE_DIALOGS } from './FrameLayer.tsx'
import { Hosts, keepMounted, touch } from './frames.ts'

afterEach(cleanup)

// A stand-in for a view's iframe (happy-dom loads no pages): the layer keeps whatever element it is given.
const frameOf = (p: number) => <section aria-label={`view ${p}`} data-p={p} />
const iframe = (p: number) => document.querySelector<HTMLElement>(`[data-p="${p}"]`)
const place = () => document.body.appendChild(document.createElement('div'))
const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) })

describe('which frames stay', () => {
  it('every shown one, then the six hidden ones shown last', () => {
    const recent = touch([], [9, 8, 7, 6, 5, 4, 3, 2, 1])
    expect([...keepMounted(new Set([1]), recent)].toSorted()).toEqual([1, 4, 5, 6, 7, 8, 9])
    expect(touch([3, 2, 1], [1])).toEqual([1, 3, 2])
  })
})

describe('the frame layer', () => {
  it('a_frame_keeps_its_element_across_a_split_and_a_dock', () => {
    const hosts = new Hosts()
    render(<FrameLayer hosts={hosts} placements={[1]} frame={frameOf} />)
    const tab = place()
    act(() => void hosts.set(1, tab))
    const el = iframe(1)
    expect(el).not.toBeNull()
    // A split: the host's place is drawn again elsewhere; then a dock to a panel.
    for (let i = 0; i < 2; i++) {
      const next = place()
      act(() => void hosts.set(1, next))
      expect(iframe(1)).toBe(el)
      expect(el!.closest<HTMLElement>('.vframe')!.hidden).toBe(false)
    }
  })

  it('the_seventh_hidden_tab_is_unmounted', () => {
    const hosts = new Hosts()
    const all = [1, 2, 3, 4, 5, 6, 7, 8]
    render(<FrameLayer hosts={hosts} placements={all} frame={frameOf} />)
    // Select each tab in turn: one shown, the ones before it hidden.
    let off: (() => void) | null = null
    for (const p of all) {
      act(() => {
        off?.()
        off = hosts.set(p, place())
      })
    }
    // 8 shown; 7..2 hidden and kept (six); 1 let go.
    expect(iframe(8)).not.toBeNull()
    for (const p of [2, 3, 4, 5, 6, 7]) {
      expect(iframe(p), `${p}`).not.toBeNull()
      expect(iframe(p)!.closest<HTMLElement>('.vframe')!.hidden).toBe(true)
      expect(iframe(p)!.closest<HTMLElement>('.vframe')!.inert).toBe(true)
    }
    expect(iframe(1)).toBeNull()
  })

  it('a_frame_is_inert_under_a_core_dialog', async () => {
    const hosts = new Hosts()
    render(<FrameLayer hosts={hosts} placements={[1]} frame={frameOf} />)
    act(() => void hosts.set(1, place()))
    const layer = document.querySelector<HTMLElement>('.frame-layer')!
    expect(layer.inert).toBe(false)
    const d = document.body.appendChild(document.createElement('dialog'))
    await act(async () => d.setAttribute('open', ''))
    expect(layer.inert).toBe(true)
    await act(async () => d.removeAttribute('open'))
    expect(layer.inert).toBe(false)
    d.remove()
  })

  it('the overlay’s layer is not inert under its own dialog, only under a core one above it', async () => {
    const hosts = new Hosts()
    const overlay = document.body.appendChild(document.createElement('dialog'))
    overlay.dataset.overlay = ''
    overlay.setAttribute('open', '')
    render(<FrameLayer hosts={hosts} placements={[1]} frame={frameOf} under={UNDER_CORE_DIALOGS} />)
    const layer = document.querySelector<HTMLElement>('.frame-layer')!
    expect(layer.inert).toBe(false)
    const d = document.body.appendChild(document.createElement('dialog'))
    await act(async () => d.setAttribute('open', ''))
    expect(layer.inert).toBe(true)
    d.remove()
    overlay.remove()
  })

  it('draws only the placements it may: an overlay’s frame is not drawn in the window’s layer', () => {
    const hosts = new Hosts()
    render(<FrameLayer hosts={hosts} placements={[1]} frame={frameOf} />)
    act(() => {
      hosts.set(1, place())
      hosts.set(2, place())
    })
    expect(iframe(1)).not.toBeNull()
    expect(iframe(2)).toBeNull()
  })

  it('a place in an area that scrolls: the frame follows a scroll and is cut to the area', () => {
    const area = document.body.appendChild(document.createElement('main'))
    area.setAttribute('data-frame-clip', '')
    area.getBoundingClientRect = () => rect(50, 400)
    const host = area.appendChild(document.createElement('div'))
    let top = 100
    host.getBoundingClientRect = () => rect(top, 180)
    const hosts = new Hosts()
    render(<FrameLayer hosts={hosts} placements={[1]} frame={frameOf} />)
    act(() => hosts.set(1, host))
    const el = document.querySelector<HTMLElement>('.vframe[data-placement="1"]')!
    expect(el.style.top).toBe('100px')
    expect(el.style.clipPath).toBe('inset(0px 0px 0px 0px)')
    // Scrolled up by 80: it moves with its place, and the 30 px above the area are cut.
    top = 20
    act(() => void area.dispatchEvent(new Event('scroll')))
    expect(el.style.top).toBe('20px')
    expect(el.style.clipPath).toBe('inset(30px 0px 0px 0px)')
    area.remove()
  })
})
