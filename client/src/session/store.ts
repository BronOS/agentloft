// Where the browser keeps its credential: `localStorage`, one key per role. `localStorage` is scoped by origin, and
// the origin includes the port, so no other local server can read it; a cookie would go to every port on the host.
// An owner and a guest in one browser keep separate keys, and neither ever falls back to the other.

export type Role = 'owner' | 'guest'

export const CREDENTIAL_KEY: Readonly<Record<Role, string>> = { owner: 'agentloft.owner', guest: 'agentloft.guest' }

export type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function readCredential(role: Role, storage: KeyStore): string | null {
  const value = storage.getItem(CREDENTIAL_KEY[role])
  return value === null || value === '' ? null : value
}

/** Keeps a credential for a role. A second invite in the same browser replaces the guest's: one guest per browser. */
export function saveCredential(role: Role, credential: string, storage: KeyStore): void {
  storage.setItem(CREDENTIAL_KEY[role], credential)
}

export function forgetCredential(role: Role, storage: KeyStore): void {
  storage.removeItem(CREDENTIAL_KEY[role])
}
