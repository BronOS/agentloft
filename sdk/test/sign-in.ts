// Signing in to a real daemon as its clients do: the owner with the token the daemon writes to its data folder,
// guests with a redeemed invite. Projects are added over the socket, so their ids are the daemon's own.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Client } from '../src/client.ts'

/** The owner's token: the daemon writes a fresh one to its data folder before it prints `listening`. */
export function ownerToken(data: string): string {
  return readFileSync(join(data, 'local-token'), 'utf8')
}

/** Adds the folder (which must exist) as a project and answers its id. One folder is one project. */
export async function addProject(owner: Client, folder: string): Promise<string> {
  return (await owner.call('project.add', { folder })).id
}

/** A token for a new guest of `project` who sees all its tabs: an invite, redeemed as the join page does. */
export async function guestToken(owner: Client, project: string): Promise<string> {
  const { link } = await owner.call('access.invite', { project, name: 'Guest', scope: 'all', tabs: [], expires: 'hour' })
  // The link's origin is the one the front door accepts (localhost, the daemon's port); the secret is its fragment.
  const at = new URL(link)
  const res = await fetch(new URL('/auth/redeem', at.origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: at.origin },
    body: JSON.stringify({ kind: 'invite', secret: at.hash.slice(1) }),
  })
  if (res.status !== 200) throw new Error(`redeeming the invite answered ${res.status}`)
  return ((await res.json()) as { credential: string }).credential
}
