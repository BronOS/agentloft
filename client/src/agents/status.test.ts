import { describe, expect, it } from 'vitest'
import { STATUS_WORDS, statusFromWire } from './status.ts'

describe('agent status', () => {
  it('reads each wire name as its mark', () => {
    expect(statusFromWire('starting')).toBe('starting')
    expect(statusFromWire('busy')).toBe('busy')
    expect(statusFromWire('waiting')).toBe('waiting')
    expect(statusFromWire('needsYou')).toBe('needs-you')
    expect(statusFromWire('exited')).toBe('exited')
    expect(statusFromWire('unknown')).toBe('unknown')
  })

  it('reads a name it does not know as unknown', () => {
    expect(statusFromWire('thinking')).toBe('unknown')
    expect(statusFromWire('needs-you')).toBe('unknown')
    expect(statusFromWire('')).toBe('unknown')
  })

  it('says each status in the mock-ups’ words', () => {
    expect(STATUS_WORDS).toEqual({ starting: 'starting', busy: 'working', waiting: 'waiting', 'needs-you': 'needs you', exited: 'exited', unknown: 'unknown' })
  })
})
