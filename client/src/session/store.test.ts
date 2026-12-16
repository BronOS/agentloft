import { describe, expect, it } from 'vitest'
import { memoryStorage } from '../../test/daemon-stub.ts'
import { CREDENTIAL_KEY, forgetCredential, readCredential, saveCredential } from './store.ts'

describe('credential store', () => {
  it('owner and guest keys never fall back to each other', () => {
    const s = memoryStorage()
    saveCredential('guest', 'guest-secret', s)
    expect(readCredential('owner', s)).toBeNull()
    saveCredential('owner', 'owner-secret', s)
    forgetCredential('guest', s)
    expect(readCredential('guest', s)).toBeNull()
    expect(readCredential('owner', s)).toBe('owner-secret')
    expect(s.getItem(CREDENTIAL_KEY.owner)).toBe('owner-secret')
  })

  it('one guest per browser: a second invite replaces the first', () => {
    const s = memoryStorage()
    saveCredential('guest', 'first', s)
    saveCredential('guest', 'second', s)
    expect(readCredential('guest', s)).toBe('second')
  })

  it('an empty value is no credential', () => {
    const s = memoryStorage()
    s.setItem(CREDENTIAL_KEY.owner, '')
    expect(readCredential('owner', s)).toBeNull()
  })
})
