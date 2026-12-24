// The releases of this app's own version (ADR 0050, 0051), for installing on a server: the app carries the package for
// the computer it runs on and the sha256 of every one. Another is downloaded once, from the public releases, and is used
// only when it has the sum the app knows.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Platform } from './ssh.ts'

export interface Package {
  path: string
  size: number
  sha256: string
}

export interface PackagesDeps {
  /** What the app carries: a `.sha256` for each platform, and the package of its own. */
  carried: string
  /** Where a downloaded one is kept. */
  cache: string
  /** Where this version's packages are, without a slash at the end. */
  from: string
  /** Shorter in tests. */
  stallMs?: number
  fetch: (url: string, init: { signal: AbortSignal; credentials: 'omit' }) => Promise<Response>
}

/** With no byte from there. */
const STALL_MS = 30_000
/** Larger than any package: a download stops there. */
const MAX_BYTES = 512 * 1024 * 1024

const nameOf = (p: Platform) => `agentloft-${p}.tar.gz`

export function packages(d: PackagesDeps) {
  /** The sum this app knows for a platform; null when it was built without one. */
  async function sum(p: Platform): Promise<string | null> {
    const text = await readFile(join(d.carried, `${nameOf(p)}.sha256`), 'utf8').catch(() => '')
    return /^([0-9a-f]{64})\b/.exec(text)?.[1] ?? null
  }

  async function check(path: string, sha256: string): Promise<Package | null> {
    try {
      const hash = createHash('sha256')
      for await (const part of createReadStream(path)) hash.update(part as Buffer)
      return hash.digest('hex') === sha256 ? { path, size: (await stat(path)).size, sha256 } : null
    } catch {
      return null
    }
  }

  return {
    has: async (p: Platform): Promise<boolean> => (await sum(p)) !== null,

    /** The package, when it is on this computer already. */
    async here(p: Platform): Promise<Package | null> {
      const sha256 = await sum(p)
      if (sha256 === null) return null
      return (await check(join(d.carried, nameOf(p)), sha256)) ?? (await check(join(d.cache, nameOf(p)), sha256))
    },

    /** Downloads it; what went wrong, in a few words, when that fails. */
    async download(p: Platform, signal: AbortSignal, progress: (got: number, of: number) => void): Promise<Package | { failed: string }> {
      const sha256 = await sum(p)
      if (sha256 === null) return { failed: 'This app does not know that package' }
      const stalled = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const alive = () => {
        clearTimeout(timer)
        timer = setTimeout(() => stalled.abort(), d.stallMs ?? STALL_MS)
      }
      alive()
      let answer: Response
      try {
        answer = await d.fetch(`${d.from}/${nameOf(p)}`, { signal: AbortSignal.any([signal, stalled.signal]), credentials: 'omit' })
      } catch {
        clearTimeout(timer)
        return { failed: 'GitHub did not answer' }
      }
      if (!answer.ok || !answer.body) {
        clearTimeout(timer)
        return { failed: `GitHub answered ${answer.status}` }
      }
      const of = Number(answer.headers.get('content-length')) || 0
      const path = join(d.cache, nameOf(p))
      const part = `${path}.${process.pid}.part`
      const hash = createHash('sha256')
      let got = 0
      try {
        await mkdir(d.cache, { recursive: true, mode: 0o700 })
        const file = await open(part, 'w', 0o600)
        try {
          for await (const bytes of answer.body as unknown as AsyncIterable<Uint8Array>) {
            alive()
            got += bytes.length
            if (got > MAX_BYTES) return { failed: 'What GitHub sent is not the package' }
            hash.update(bytes)
            await file.writeFile(bytes)
            progress(got, of)
          }
        } finally {
          await file.close()
        }
        if (hash.digest('hex') !== sha256) return { failed: 'What GitHub sent is not the package' }
        await rename(part, path)
        return { path, size: got, sha256 }
      } catch (e) {
        return { failed: (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'This computer has no room for it' : 'The download was cut off' }
      } finally {
        clearTimeout(timer)
        await rm(part, { force: true })
      }
    },
  }
}

export type Packages = ReturnType<typeof packages>
