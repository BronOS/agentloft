import { describe, expect, it } from 'vitest'
import { readiness } from './readiness.ts'

describe('an agent row’s readiness', () => {
  it('ready starts the agent, with no reason shown', () => {
    expect(readiness({ state: 'ready' }, true)).toEqual({ held: null, icon: null, way: 'start', fresh: false })
  })

  it('not signed in still starts it: the agent signs in in its own tab', () => {
    expect(readiness({ state: 'notSignedIn' }, true)).toEqual({ held: 'not signed in', icon: 'warn', way: 'start', fresh: false })
  })

  it('not approved yet asks for the approval first, marked New', () => {
    expect(readiness({ state: 'notApproved' }, false)).toEqual({ held: null, icon: null, way: 'approve', fresh: true })
  })

  it('not installed and a failed check lead to its row in Settings', () => {
    expect(readiness({ state: 'notInstalled' }, true)).toEqual({ held: 'not installed', icon: 'warn', way: 'settings', fresh: false })
    expect(readiness({ state: 'failed' }, true)).toEqual({ held: 'its check failed', icon: 'warn', way: 'settings', fresh: false })
  })

  it('off in this project leads to Settings, whatever else is true', () => {
    expect(readiness({ state: 'notInstalled' }, false)).toEqual({ held: 'off here', icon: 'power', way: 'settings', fresh: false })
    expect(readiness({ state: 'ready' }, false).held).toBe('off here')
  })

  it('still checking starts it as it is', () => {
    expect(readiness({ state: 'checking' }, true)).toEqual({ held: null, icon: null, way: 'start', fresh: false })
  })

  it('an agent whose plugin is gone leads to Plugins to find one', () => {
    expect(readiness(undefined, false)).toEqual({ held: 'no plugin', icon: 'warn', way: 'discover', fresh: false })
  })

  it('a state this window does not know starts it, and the daemon says if it cannot', () => {
    expect(readiness({ state: 'somethingNew' }, true).way).toBe('start')
  })
})
