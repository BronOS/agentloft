// A throwaway debug daemon serving the test page (`--client-dir`), the way e2e/fixture.ts starts one: its own 0700
// data folder and HOME under /tmp, /bin/sh as the shell, stdin held open so it exits with the runner. The owner signs
// in through `aloft open --print`. Nothing here ships.

import { Client } from '@agentloft/sdk/client.ts'

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = process.env.AGENTLOFT_BIN_DIR ?? join(ROOT, 'target', 'debug')
const START_MS = 15_000

export interface HarnessDaemon {
  url: string
  /** The folder the page adds as its project. */
  folder: string
  pid: number
  /** A sign-in link to the test page with `query` (see main.tsx). */
  link(query: Record<string, string | number>): Promise<string>
  /** Another owner device's connection over the sdk: another window, as far as the page can tell. */
  owner(): Promise<Client>
  stop(): Promise<void>
}

export async function startDaemon(clientDir: string): Promise<HarnessDaemon> {
  // The data folder and HOME side by side: the daemon grants nothing beneath its data folder.
  const root = mkdtempSync('/tmp/al-h-')
  const dataDir = join(root, 'd')
  mkdirSync(dataDir, { mode: 0o700 })
  const home = join(root, 'home')
  const folder = join(home, 'harbor')
  mkdirSync(folder, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    AGENTLOFT_DATA_DIR: dataDir,
    HOME: home,
    SHELL: '/bin/sh',
  }
  const child: ChildProcess = spawn(
    join(BIN, 'agentloft-daemon'),
    ['--exit-with-stdin', '--port', '0', '--client-dir', clientDir],
    { env, stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the daemon did not listen')), START_MS)
    child.once('exit', (code) => reject(new Error(`the daemon exited (${code}) before listening`)))
    createInterface({ input: child.stdout! }).on('line', (line) => {
      const m = /^listening 127\.0\.0\.1:(\d+)$/.exec(line)
      if (!m) return
      clearTimeout(timer)
      child.removeAllListeners('exit')
      resolve(Number(m[1]))
    })
  })
  const url = `http://localhost:${port}`
  /** A one-time pairing secret, from `aloft open --print`. */
  const secret = () =>
    new Promise<string>((resolve, reject) => {
      execFile(join(BIN, 'aloft'), ['open', '--print'], { env, timeout: START_MS }, (err, stdout) => {
        const line = stdout.split('\n').find((l) => l.startsWith('http'))
        if (err || !line) return reject(err ?? new Error(`aloft open --print printed no link: ${stdout}`))
        resolve(new URL(line).hash.slice(1))
      })
    })
  const clients: Client[] = []
  return {
    url,
    folder,
    pid: child.pid!,
    link: async (query) => {
      const q = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))
      return `${url}/open?${q}#${await secret()}`
    },
    owner: async () => {
      const res = await fetch(`${url}/auth/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url },
        body: JSON.stringify({ kind: 'pair', secret: await secret() }),
        signal: AbortSignal.timeout(START_MS),
      })
      if (!res.ok) throw new Error(`redeem: ${res.status}`)
      const { credential } = (await res.json()) as { credential: string }
      const client = await Client.connect(`ws://localhost:${port}/ws`, credential)
      clients.push(client)
      return client
    },
    stop: async () => {
      for (const c of clients.splice(0)) c.close()
      if (child.exitCode === null) {
        const gone = new Promise((r) => child.once('exit', r))
        child.stdin?.end()
        await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))])
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}
