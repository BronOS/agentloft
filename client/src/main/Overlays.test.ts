import type { Layout, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { endedOf, noteExits } from './Overlays.tsx'

const running = (terminal: number) => ({ terminal, state: { kind: 'running' } }) as unknown as TabInfo
const exited = (terminal: number, closed: boolean) => ({ terminal, state: { kind: 'exited', code: 0, closed } }) as unknown as TabInfo
const withOverlay = (terminal: number, t: TabInfo) => ({
  layouts: { p: { rev: 1, layout: { overlays: [{ terminal }] } as unknown as Layout } },
  tabs: { p: [t] },
})
const map = (...ts: TabInfo[]) => new Map(ts.map((t) => [t.terminal, t]))

describe('how an overlay ended', () => {
  it('seen in the tabs drawn before: by itself', () => {
    expect(endedOf(7, map(exited(7, false)), map())).toBe('itself')
  })

  it('its end and its removal drawn at once: by itself still, from the change that told it', () => {
    // The tabs drawn before had it running; by the next drawing it is gone. The end came in a change between.
    noteExits(withOverlay(8, exited(8, false)))
    expect(endedOf(8, map(running(8)), map())).toBe('itself')
  })

  it('closed for it, elsewhere: told as such', () => {
    noteExits(withOverlay(9, exited(9, true)))
    expect(endedOf(9, map(running(9)), map())).toBe('elsewhere')
  })

  it('nothing told: unknown', () => {
    expect(endedOf(10, map(running(10)), map())).toBeNull()
  })
})
