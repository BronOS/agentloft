import type { SendTo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SendSplit, type SplitSend } from './SendHost.tsx'
import { isOwn, SendLine, SendSplitButton } from './SendSplit.tsx'

afterEach(cleanup)

function rig(sendTo: SendTo, press: SplitSend['press'] = async () => {}) {
  const split: SplitSend = {
    targets: [{ terminal: 1, title: 'webhooks retry backoff and the dead letter queue', mark: 'C', status: 'waiting' }],
    kinds: [{ agent: 'codex', label: 'Codex', mark: 'X', models: [] }],
    press: vi.fn(press),
    pick: vi.fn(), last: () => null, sentTo: () => {}, openTab: () => Promise.reject(new Error('no tab')),
  }
  render(
    <SendSplit.Provider value={split}>
      <SendSplitButton sendTo={sendTo} placement={7} plugin="Reply" own />
    </SendSplit.Provider>,
  )
  return split
}
const main = () => screen.getByRole('group', { name: 'Send the view’s text' }).querySelector<HTMLButtonElement>('button.main')!
const more = () => screen.getByRole('button', { name: 'Choose where to send' })

describe('the view’s Send to button', () => {
  it('to its tab: names it, with the full words in its title, and a press sends there', () => {
    const s = rig({ terminal: 1 })
    expect(main().textContent).toContain('Send to webhooks retry backoff and the dead letter queue')
    expect(main().title).toContain('Send to webhooks retry backoff and the dead letter queue')
    fireEvent.click(main())
    expect(s.press).toHaveBeenCalledWith(7, 'Reply', { terminal: 1 })
  })

  it('to its tab when another has its name: says which by the picker’s number', () => {
    const split: SplitSend = {
      targets: [
        { terminal: 4, title: 'Codex', mark: 'X', status: 'waiting' },
        { terminal: 9, title: 'Codex', mark: 'X', status: 'waiting' },
      ],
      kinds: [],
      press: vi.fn(async () => {}),
      pick: vi.fn(), last: () => null, sentTo: () => {}, openTab: () => Promise.reject(new Error('no tab')),
    }
    render(
      <SendSplit.Provider value={split}>
        <SendSplitButton sendTo={{ terminal: 4 }} placement={7} plugin="Reply" own />
      </SendSplit.Provider>,
    )
    expect(main().textContent).toContain('Send to Codex 1')
  })

  it('a line declared with the default: in the button’s hint for an own plugin, and the press carries it', () => {
    const line = 'These are my notes on the reply above; please address each one.'
    const s = rig({ terminal: 1, typed: line })
    // This browser has no hints: the title says it all.
    expect(main().title).toBe(`Send to webhooks retry backoff and the dead letter queue, then types: “${line}”`)
    expect(screen.queryByRole('note')).toBeNull()
    fireEvent.click(main())
    expect(s.press).toHaveBeenCalledWith(7, 'Reply', { terminal: 1, typed: line })
  })

  it('another plugin’s line is in sight, whole, as text', () => {
    render(<SendLine line="<b>all</b> of it" />)
    expect(screen.getByRole('note', { name: 'The line Send to types after the text' }).textContent).toContain('<b>all</b> of it')
  })

  it('only agentloft’s own ids are own', () => {
    expect(['agentloft.reply', 'agentloftx.reply', 'dev.agentloft.reply'].map(isOwn)).toEqual([true, false, false])
  })

  it('names the view it sends for, so the picker can open under its ▾', () => {
    rig({ terminal: 1 })
    expect(screen.getByRole('group', { name: 'Send the view’s text' }).dataset.placement).toBe('7')
  })

  it('to a new tab: names the agent, and a press sends there', () => {
    const s = rig({ newTab: { agent: 'codex' } })
    expect(main().textContent).toContain('Send to a new Codex tab')
    fireEvent.click(main())
    expect(s.press).toHaveBeenCalledWith(7, 'Reply', { newTab: { agent: 'codex' } })
  })

  it('its tab gone: reads Send to… and opens the picker, sending nothing', () => {
    const s = rig({ terminal: 9 })
    expect(main().textContent).toBe('Send to…')
    fireEvent.click(main())
    expect(s.press).not.toHaveBeenCalled()
    expect(s.pick).toHaveBeenCalledWith(7, 'Reply', { terminal: 9 })
  })

  it('▾ opens the picker for the view', () => {
    const s = rig({ terminal: 1 })
    fireEvent.click(more())
    expect(s.pick).toHaveBeenCalledWith(7, 'Reply', { terminal: 1 })
  })

  it('both parts are disabled while a press is in flight', async () => {
    let done: (() => void) | null = null
    const s = rig({ terminal: 1 }, () => new Promise<void>((r) => (done = r)))
    fireEvent.click(main())
    expect(main().getAttribute('aria-disabled')).toBe('true')
    expect(more().getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(main())
    fireEvent.click(more())
    expect(s.press).toHaveBeenCalledTimes(1)
    expect(s.pick).not.toHaveBeenCalled()
    await act(async () => done!())
    expect(main().hasAttribute('aria-disabled')).toBe(false)
  })
})
