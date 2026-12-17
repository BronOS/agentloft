// Builds the test page into `out`, for a debug daemon to serve with `--client-dir`. Nothing here ships.

import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export function buildPage(out: string): void {
  execFileSync('pnpm', ['exec', 'vite', 'build', '-c', join(HERE, 'vite.config.ts'), '--logLevel', 'error'], {
    cwd: join(HERE, '..', '..'),
    stdio: 'inherit',
    env: { ...process.env, HARNESS_OUT: out },
  })
}
