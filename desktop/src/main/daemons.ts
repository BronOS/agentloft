// The daemons on other computers this app connects to: the list the app keeps (no secret in it), a pasted link, and what
// a page there reports. All of it comes from outside, so all of it is read strictly.

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DaemonReport } from '@agentloft/sdk/bridge.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { hostOf, isInstall, parseSpec, type SshSpec } from './ssh.ts'

/** This computer's own daemon, among the others' origins. */
export const HERE = 'here'

export interface Known {
  /** `https://example.com`: scheme, host and port, nothing more. Over SSH, this computer's end of the tunnel:
   * `http://my-server.localhost:21500`. */
  origin: string
  name: string
  /** The project its last window showed. */
  last?: ProjectId
  /** Reached over SSH, and how. */
  ssh?: SshSpec
  /** Over SSH: the installation the app signed in to there. */
  install?: string
}

/** How a daemon's address is shown: its URL, or what `ssh` is told. */
export const addressOf = (d: Pick<Known, 'origin' | 'ssh'>): string =>
  d.ssh ? `${d.ssh.to}${d.ssh.port === undefined ? '' : ` port ${d.ssh.port}`} · over SSH` : d.origin

/** What a daemon is called while it has given no name. */
export const hostName = (d: Pick<Known, 'origin' | 'ssh'>): string => (d.ssh ? hostOf(d.ssh.to) : new URL(d.origin).host)

/** Whether an origin can be this computer's end of a tunnel. */
export const isTunnel = (origin: string): boolean => /^http:\/\/[a-z0-9-]{1,63}\.localhost:\d+$/.test(origin)

/** The origin of a web address, or null; an address with a name or a password in it has none here. */
export function webOrigin(url: string): string | null {
  try {
    const u = new URL(url)
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '' ? u.origin : null
  } catch {
    return null
  }
}

const isOrigin = (v: unknown): v is string => typeof v === 'string' && v.length <= 300 && webOrigin(v) === v

export const daemonId = (v: unknown): v is string => v === HERE || isOrigin(v)

/** Where a daemon's page keeps its sign-in: storage of its own, that no other daemon's page shares. */
export const partition = (origin: string): string => `persist:daemon-${createHash('sha256').update(origin).digest('hex').slice(0, 32)}`

/** A pasted link from `aloft link`: where it goes, or what is wrong with it. */
export function parseLink(text: string): { origin: string; url: string } | { error: string } {
  const t = text.trim()
  const origin = t.length <= 2048 ? webOrigin(t) : null
  if (!origin) return { error: 'This is not a link. Paste the whole line that aloft link printed.' }
  const u = new URL(t)
  if (u.pathname === '/join') return { error: 'This is an invite for a guest. Open it in a browser.' }
  if (u.hash.length < 2) return { error: 'This is only the address. Signing in needs the whole link, with the part after #.' }
  if (u.pathname !== '/open') return { error: 'This is not a sign-in link. Paste the whole line that aloft link printed.' }
  if (u.hostname === 'localhost')
    return { error: 'This link works only on the computer it was made on. Set a listen address or a public URL there, then make a new link.' }
  return { origin, url: `${origin}/open${u.hash}` }
}

/** A name as a list or a system dialog shows it: one line, short, no invisible characters. */
export const plainName = (v: unknown, or: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 64) : ''
  return s || or
}

/** The name a daemon goes by here: the one its page gives, unless that is this computer's label or another daemon's
 * name; then its address. */
export const nameFor = (origin: string, given: string, all: readonly Known[], ssh?: SshSpec): string => {
  const same = given.toLowerCase()
  const taken = /^this (computer|mac)$/.test(same) || all.some((k) => k.origin !== origin && k.name.toLowerCase() === same)
  return given && !taken ? given : hostName({ origin, ...(ssh ? { ssh } : {}) })
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? Math.min(v, 9999) : 0)
const REASONS = ['spent', 'missing', 'limited', 'refused', 'unreachable'] as const

/** What a page there reports, or null when it is nothing of the kind. */
export function parseReport(v: unknown): DaemonReport | null {
  if (typeof v !== 'object' || v === null) return null
  const r = v as Record<string, unknown>
  if (r.kind === 'away' || r.kind === 'notAllowed') return { kind: r.kind }
  if (r.kind === 'linkFailed') {
    const reason = REASONS.find((x) => x === r.reason)
    return reason ? { kind: 'linkFailed', reason } : null
  }
  if (r.kind !== 'here') return null
  const fresh = Array.isArray(r.newClients) ? r.newClients.slice(0, 20) : []
  return {
    kind: 'here',
    computer: plainName(r.computer, ''),
    needs: count(r.needs),
    projects: count(r.projects),
    protocol: count(r.protocol),
    newClients: fresh.flatMap((c: unknown) => {
      const { id, name } = (c ?? {}) as { id?: unknown; name?: unknown }
      return typeof id === 'string' && id.length <= 128 ? [{ id, name: plainName(name, 'A browser') }] : []
    }),
  }
}

const FILE = 'daemons.json'
const PROJECT = /^[A-Za-z0-9_-]{1,64}$/

/** The list from its file: each origin once, at most 64; anything else is dropped. */
export function parseKnown(text: string): Known[] {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  const out = new Map<string, Known>()
  for (const d of v.slice(0, 64)) {
    const { origin, name, last, ssh: how, install } = (d ?? {}) as Record<string, unknown>
    if (!isOrigin(origin) || out.has(origin)) continue
    const ssh = how === undefined ? null : parseSpec(how)
    // One whose way there cannot be read is no daemon at that address.
    if (how !== undefined && (!ssh || !isTunnel(origin) || !isInstall(install))) continue
    const at = { origin, ...(ssh ? { ssh, install: install as string } : {}) }
    out.set(origin, { ...at, name: plainName(name, hostName(at)), ...(typeof last === 'string' && PROJECT.test(last) ? { last } : {}) })
  }
  return [...out.values()]
}

export interface KnownList {
  all(): readonly Known[]
  get(origin: string): Known | undefined
  put(d: Known): Promise<void>
  remove(origin: string): Promise<void>
}

export async function knownList(userData: string): Promise<KnownList> {
  const path = join(userData, FILE)
  let list = await readFile(path, 'utf8').then(parseKnown, () => [])
  let writes: Promise<void> = Promise.resolve()
  const save = () => {
    const text = `${JSON.stringify(list)}\n`
    writes = writes
      .then(async () => {
        await mkdir(userData, { recursive: true, mode: 0o700 })
        await writeFile(`${path}.new`, text, { mode: 0o600 })
        await rename(`${path}.new`, path)
      })
      .catch(() => {})
    return writes
  }
  return {
    all: () => list,
    get: (origin) => list.find((d) => d.origin === origin),
    put(d) {
      const old = list.find((x) => x.origin === d.origin)
      if (old && old.name === d.name && old.last === d.last && old.install === d.install && JSON.stringify(old.ssh) === JSON.stringify(d.ssh)) return writes
      list = old ? list.map((x) => (x === old ? d : x)) : [...list, d]
      return save()
    },
    remove(origin) {
      list = list.filter((d) => d.origin !== origin)
      return save()
    },
  }
}

export const NO_ANSWER = 'It does not answer.'

/** Why a page did not load, in words: Chromium's own code decides whether it was the certificate. */
export const loadFailure = (code: number, description: string): string =>
  code <= -200 && code > -300 ? `Its certificate is not valid (${description}).` : NO_ANSWER
