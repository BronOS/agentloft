// The app's own settings (its look and its keys), for every window, whichever daemon it is on: one small file in the
// app's folder. A page hands over a change; only its good fields are taken (`merge`).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { merge, type ClientSettings } from '@agentloft/sdk/client-settings.ts'

const FILE = 'client-settings.json'

export interface Keeper {
  now(): ClientSettings | null
  set(change: unknown): Promise<ClientSettings>
}

/** Reads what is kept; `now()` is `null` until the first change. Writes follow one another, each whole. */
export async function keeper(userData: string, mac: boolean): Promise<Keeper> {
  const path = join(userData, FILE)
  let kept: ClientSettings | null = null
  try {
    const stored: unknown = JSON.parse(await readFile(path, 'utf8'))
    kept = merge(null, stored, mac)
  } catch {
    // None yet, or a file that does not read: the page starts them.
  }
  let writes: Promise<void> = Promise.resolve()
  return {
    now: () => kept,
    async set(change) {
      const next = merge(kept, change, mac)
      kept = next
      const write = writes.then(async () => {
        await mkdir(userData, { recursive: true, mode: 0o700 })
        await writeFile(`${path}.new`, `${JSON.stringify(next)}\n`, { mode: 0o600 })
        await rename(`${path}.new`, path)
      })
      writes = write.catch(() => {})
      await write
      return next
    },
  }
}
