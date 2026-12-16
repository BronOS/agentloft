// The daemon package's binaries for one test file: built, then copied into a folder of this process's own, and run
// from there. Cargo re-links `target/debug/<bin>` on every build, even one with nothing to compile, and `node --test`
// runs the files in parallel, each building in its `before`: a file that ran `target/debug/<bin>` while another one
// built could find it missing (ENOENT, seen on CI).

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const root = join(import.meta.dirname, '..', '..')

export type Bin = 'agentloft-daemon' | 'fidelity-snapshot'

const copies = new Map<Bin, string>()
let dir: string | null = null

/** Builds `name` (once per process) and answers the path of this process's own copy of it. */
export function bin(name: Bin): string {
  const made = copies.get(name)
  if (made) return made
  execFileSync('cargo', ['build', '-q', '-p', 'agentloft-daemon', '--bin', name], {
    cwd: root,
    stdio: 'inherit',
    timeout: 600_000,
  })
  if (!dir) {
    const made = mkdtempSync(join(tmpdir(), 'agentloft-bins-'))
    process.on('exit', () => rmSync(made, { recursive: true, force: true }))
    dir = made
  }
  const copy = join(dir, name)
  // Another file's build can be re-linking it right now: the path is back a moment later.
  for (let tries = 1; ; tries++) {
    try {
      copyFileSync(join(root, 'target', 'debug', name), copy)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || tries >= 100) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  copies.set(name, copy)
  return copy
}
