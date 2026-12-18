import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectDeps } from './effects.ts'
import { NOTICE_MS, noticeHere, PluginNoticeList, PluginNotices, runEffect, type Reveal } from './notices.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
beforeEach(() => void vi.useFakeTimers())

const NAMES = new Map([['dev.x.review', 'Reviewer']])

function deps() {
  const done: string[] = []
  const d: EffectDeps = {
    openLink: async (url) => void done.push(`open ${url}`),
    copy: async (text) => (done.push(`copy ${text}`), true),
  }
  return { d, done }
}

describe('a plugin’s notices', () => {
  it('one for a project shows only in that project’s windows; one for none, in every window', { timeout: 2000 }, () => {
    const n = { plugin: 'dev.x.review', text: 'Done', level: 'info' } as const
    expect(noticeHere({ ...n, project: 'p1' }, 'p1')).toBe(true)
    expect(noticeHere({ ...n, project: 'p1' }, 'p2')).toBe(false)
    expect(noticeHere({ ...n, project: 'p1' }, null)).toBe(false)
    expect(noticeHere(n, 'p2')).toBe(true)
    expect(noticeHere(n, null)).toBe(true)
  })

  it('shows one in the plugin’s name, and drops it after its time', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('Reviewer', '3 files reviewed', 'info'))
    expect(screen.getByText('Reviewer: 3 files reviewed')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(NOTICE_MS.info - 1))
    expect(screen.queryByText('Reviewer: 3 files reviewed')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(1))
    expect(screen.queryByText('Reviewer: 3 files reviewed')).toBeNull()
  })

  it('an error stays longer, and can be dismissed', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('Reviewer', 'cannot reach GitHub', 'error'))
    act(() => void vi.advanceTimersByTime(NOTICE_MS.info))
    expect(screen.getByText('Reviewer: cannot reach GitHub')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Reviewer: cannot reach GitHub')).toBeNull()
  })

  it('plugin text is drawn as text', () => {
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    act(() => n.show('<b>agentloft</b>', '<img src=x onerror=alert(1)>', 'warn'))
    expect(screen.getByText('<b>agentloft</b>: <img src=x onerror=alert(1)>')).toBeTruthy()
    expect(document.querySelector('img')).toBeNull()
  })
})

const NO_REVEAL: Reveal = { name: () => null, show: () => {} }

describe('a backend’s effects in this client', () => {
  it('right after the person’s press, a link opens at once', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'https://example.com/pr/1' }, click: true }, NAMES, n, NO_REVEAL, d)
    expect(done).toEqual(['open https://example.com/pr/1'])
    expect(n.get()).toEqual([])
  })

  it('without a press it asks first, in the plugin’s name; Not now does nothing', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'https://example.com/pr/1' }, click: false }, NAMES, n, NO_REVEAL, d)))
    expect(screen.getByText(/Reviewer wants to open/).textContent).toBe('Reviewer wants to open example.com')
    expect(done).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await act(async () => ran)
    expect(done).toEqual([])
    expect(screen.queryByText(/wants to open/)).toBeNull()
  })

  it('the person’s Open opens it; a copy asks the same way', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'copy', text: 'abc123' }, click: false }, NAMES, n, NO_REVEAL, d)))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await act(async () => ran)
    expect(done).toEqual(['copy abc123'])
  })

  it('only web and mail links: anything else is never asked about', async () => {
    const { d, done } = deps()
    const n = new PluginNotices()
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'file:///etc/passwd' }, click: true }, NAMES, n, NO_REVEAL, d)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'open', url: 'javascript:alert(1)' }, click: false }, NAMES, n, NO_REVEAL, d)
    expect(done).toEqual([])
    expect(n.get()).toEqual([])
  })

  it('a newer ask from the same plugin replaces the older, which counts as no', async () => {
    const n = new PluginNotices()
    const first = n.ask('Reviewer', { kind: 'open', url: 'https://a.example/' })
    void n.ask('Reviewer', { kind: 'open', url: 'https://b.example/' })
    expect(await first).toBe(false)
    expect(n.get()).toHaveLength(1)
  })

  it('reveal shows a terminal or a view of this window; focus also gives the view the keys', async () => {
    const shown: string[] = []
    const reveal: Reveal = { name: (t) => ('terminal' in t ? 'server' : 'Review'), show: (t, keys) => void shown.push(`${JSON.stringify(t)} ${keys}`) }
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { terminal: 7 } }, click: true }, NAMES, new PluginNotices(), reveal)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'focus', placement: 6 }, click: true }, NAMES, new PluginNotices(), reveal)
    expect(shown).toEqual(['{"terminal":7} false', '{"placement":6} true'])
  })

  it('without a click a reveal asks first; one not this window’s to show is dropped', async () => {
    const shown: string[] = []
    const reveal: Reveal = { name: (t) => ('placement' in t && t.placement === 6 ? 'Review' : null), show: (t) => void shown.push(JSON.stringify(t)) }
    const n = new PluginNotices()
    render(<PluginNoticeList notices={n} />)
    await runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 9 } }, click: false }, NAMES, n, reveal)
    expect(n.get()).toEqual([])
    let ran: Promise<void> = Promise.resolve()
    act(() => void (ran = runEffect({ plugin: 'dev.x.review', effect: { kind: 'reveal', target: { placement: 6 } }, click: false }, NAMES, n, reveal)))
    expect(screen.getByText('Reviewer wants to show Review')).toBeTruthy()
    expect(shown).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    await act(async () => ran)
    expect(shown).toEqual(['{"placement":6}'])
  })
})
