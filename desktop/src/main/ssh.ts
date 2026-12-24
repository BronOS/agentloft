// What the app says to `ssh` and hears from it, as plain functions (docs/design/018-ssh). The app runs the system's own
// `ssh`, so the person's config, keys, agent and jump hosts work as in their terminal. What is typed is checked here and
// goes to `ssh` as an argument after `--`: never through a shell on this computer. The command on the server is fixed.

import { homedir } from 'node:os'
import { join } from 'node:path'

/** How a server is reached, as the app keeps it. No secret in it. */
export interface SshSpec {
  /** What the person types after `ssh`: `you@my-server`, or a name from their SSH config. */
  to: string
  /** None: 22, or what the SSH config says. */
  port?: number
  /** `auto`: whatever `ssh` does by itself. */
  auth: 'auto' | 'key' | 'pass'
  /** The key file, for `key`. */
  key?: string
}

/** What went wrong, in words, and maybe the command that shows or fixes it. `asks`: trying again by itself is no use,
 * the person has to do something. */
export interface Wrong {
  text: string
  command?: string
  field?: 'to' | 'port' | 'key' | 'pass' | 'link'
  asks?: boolean
  cancelled?: boolean
}

/** The person gave it up. */
export const CANCELLED: Wrong = { text: '', cancelled: true }

const HOST = /^[A-Za-z0-9_:][A-Za-z0-9_.:%-]{0,252}$/
const USER = /^[A-Za-z0-9_.+][A-Za-z0-9_.+@\\-]{0,63}$/

const isPort = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 65536

/** The host of `to`, without the user's name. */
export const hostOf = (to: string): string => to.slice(to.lastIndexOf('@') + 1)

export const isTo = (v: unknown): v is string => {
  if (typeof v !== 'string') return false
  const at = v.lastIndexOf('@')
  return HOST.test(v.slice(at + 1)) && (at < 0 || USER.test(v.slice(0, at)))
}

const isKey = (v: unknown): v is string => typeof v === 'string' && v.length <= 1024 && /^(~\/|\/)[^\x00-\x1f\x7f]+$/.test(v)

/** The form as the person filled it in. */
export function parseForm(v: { to: string; port: string; auth: string; key: string }): SshSpec | Wrong {
  let to = v.to.trim().replace(/^ssh\s+/, '')
  let port = v.port.trim()
  // `my-server:2222`, which ssh itself does not take; an IPv6 address has more than one colon.
  const pasted = /^([^:]+):(\d{1,5})$/.exec(to)
  if (pasted && port === '') [to, port] = [pasted[1]!, pasted[2]!]
  if (to === '') return { text: 'Type the server, such as you@my-server.', field: 'to' }
  if (!isTo(to)) return { text: 'This is not a server’s name. It looks like you@my-server, or a name from your SSH config.', field: 'to' }
  if (port !== '' && !(/^\d+$/.test(port) && isPort(Number(port)))) return { text: 'A port is a number from 1 to 65535.', field: 'port' }
  const base = { to, ...(port === '' ? {} : { port: Number(port) }) }
  if (v.auth === 'pass') return { ...base, auth: 'pass' }
  if (v.auth !== 'key') return { ...base, auth: 'auto' }
  return isKey(v.key) ? { ...base, auth: 'key', key: v.key } : { text: 'Choose a key file.', field: 'key' }
}

/** One the app kept, read strictly. */
export function parseSpec(v: unknown): SshSpec | null {
  if (typeof v !== 'object' || v === null) return null
  const { to, port, auth, key } = v as Record<string, unknown>
  if (!isTo(to) || (port !== undefined && !isPort(port))) return null
  const base = { to, ...(port === undefined ? {} : { port }) }
  if (auth === 'auto' || auth === 'pass') return { ...base, auth }
  return auth === 'key' && isKey(key) ? { ...base, auth, key } : null
}

export const sameServer = (a: SshSpec, b: SshSpec): boolean => a.to === b.to && a.port === b.port

/** The page's name for the tunnel: one label, so that each server's page keeps its sign-in apart. */
export function labelOf(to: string): string {
  const s = hostOf(to).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '')
  return s || 'server'
}

/** The server's own command, the same for everyone: finds `aloft` there (over SSH the PATH is often only the system's)
 * and runs the server's end. In single quotes for whatever shell the account has, so it holds none, and no `!` or `\`. */
export const remoteCommand = (link: boolean): string =>
  `sh -c 'for a in "\${XDG_DATA_HOME:-$HOME/.local/share}/agentloft/bin/aloft" "$HOME/Library/Application Support/agentloft/bin/aloft" "$(command -v aloft)" "$HOME/.local/bin/aloft" /usr/local/bin/aloft /opt/homebrew/bin/aloft; do if [ -x "$a" ]; then exec "$a" tunnel${link ? ' --link' : ''}; fi; done; echo aloftTunnel missing'`

export const homePath = (p: string): string => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)

/** What both runs of `ssh` begin with; `config`: a test's own file in place of the person's. */
function common(spec: SshSpec, config: string | undefined): string[] {
  return [...(config ? ['-F', config] : []), ...(spec.port === undefined ? [] : ['-p', String(spec.port)])]
}

/** `ssh`'s arguments for the tunnel. What the person's config says stands, except what would stop this command from
 * being the connection's one owner. */
export function sshArgs(spec: SshSpec, o: { socket: string; remote: number; link: boolean; config?: string | undefined }): string[] {
  const set = {
    BatchMode: 'no',
    LogLevel: 'ERROR',
    ExitOnForwardFailure: 'yes',
    ConnectTimeout: '15',
    ServerAliveInterval: '5',
    ServerAliveCountMax: '3',
    ControlMaster: 'no',
    ControlPath: 'none',
    RemoteCommand: 'none',
    SessionType: 'default',
    StdinNull: 'no',
    ForkAfterAuthentication: 'no',
    ClearAllForwardings: 'no',
    PermitLocalCommand: 'no',
    ForwardAgent: 'no',
    ForwardX11: 'no',
    ...(spec.auth === 'key' ? { IdentitiesOnly: 'yes' } : {}),
    ...(spec.auth === 'pass' ? { PubkeyAuthentication: 'no', PreferredAuthentications: 'keyboard-interactive,password' } : {}),
  }
  return [
    '-T',
    ...common(spec, o.config),
    ...Object.entries(set).flatMap(([k, v]) => ['-o', `${k}=${v}`]),
    // `%` begins one of ssh's own tokens in a file's name.
    ...(spec.auth === 'key' ? ['-i', homePath(spec.key!).replaceAll('%', '%%')] : []),
    '-L',
    `${o.socket}:127.0.0.1:${o.remote}`,
    '--',
    spec.to,
    remoteCommand(o.link),
  ]
}

/** `ssh -G`: how `ssh` itself reads the name, without connecting. */
export const lookupArgs = (spec: SshSpec, config?: string): string[] => ['-G', ...common(spec, config), '--', spec.to]

/** Who a password typed for `spec` is for, from `ssh -G`: `you@the.real.host`, and the name as typed. Nobody when
 * another host is on the way: it may ask first, in the very same words. */
export function whoFrom(printed: string, spec: SshSpec): string[] {
  const field = (name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(printed)?.[1]
  if ([field('proxyjump'), field('proxycommand')].some((v) => v && v !== 'none')) return []
  const user = field('user')
  return user ? [field('hostname'), hostOf(spec.to)].flatMap((h) => (h ? [`${user}@${h}`.toLowerCase()] : [])) : []
}

/** The server's one line. */
export type Said = { port: number; install: string; link?: string } | { error: string }

/** An installation of agentloft's own id. */
export const isInstall = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)

/** The answer in what the server has printed so far, or null while there is none: a login script may print around it. */
export function readSaid(out: string): Said | null {
  for (const line of out.split('\n').slice(0, -1)) {
    if (line.trim() === 'aloftTunnel missing') return { error: 'missing' }
    if (!line.startsWith('{') || !line.includes('"aloftTunnel"')) continue
    try {
      const v = JSON.parse(line) as Record<string, unknown>
      if (typeof v.error === 'string') return { error: v.error }
      if (isPort(v.port) && !isInstall(v.install)) return { error: 'old' }
      if (isPort(v.port)) return { port: v.port, install: v.install as string, ...(typeof v.link === 'string' ? { link: v.link } : {}) }
    } catch {
      // Not ours.
    }
  }
  return null
}

const older = (host: string): Wrong => ({ text: `The agentloft on ${host} is older than this app. Update it there.` })

/** The name leads to another computer than the one the app signed in to: its sign-in is not for this one. */
export const anotherOne = (spec: SshSpec): Wrong => ({
  text: `${hostOf(spec.to)} leads to another agentloft than the one this app signed in to. If that is right, remove it from the list of daemons and connect again.`,
  field: 'to',
  asks: true,
})

/** What the server's end said instead of a port. */
export function saidWrong(error: string, spec: SshSpec): Wrong {
  const host = hostOf(spec.to)
  if (error === 'missing') return { text: `${host} has no agentloft. Install it there first, then connect again.` }
  if (error === 'notRunning') return { text: `agentloft is on ${host}, but it is not running. Start it there:`, command: 'aloft service install' }
  if (error === 'old') return older(host)
  return { text: `agentloft on ${host} did not let this app in.` }
}

const plain = (s: string, max = 200): string => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, max)

/** `ssh` as the person would type it. */
export const typed = (spec: SshSpec): string =>
  ['ssh', ...(spec.port === undefined ? [] : ['-p', String(spec.port)]), ...(spec.auth === 'key' ? ['-i', /^[\w./~@+-]+$/.test(spec.key!) ? spec.key! : `'${spec.key!.replaceAll("'", `'\\''`)}'`] : []), spec.to].join(' ')

/** Why `ssh` ended without an answer, from what it wrote. */
export function sshWrong(stderr: string, spec: SshSpec): Wrong {
  const host = hostOf(spec.to)
  const lines = stderr.split('\n').map((l) => plain(l)).filter((l) => l !== '' && !/^@+$/.test(l))
  const line = (re: RegExp) => lines.find((l) => re.test(l))
  const changed = /Host key for (\S+) has changed/.exec(stderr)
  if (changed) {
    const known = plain(changed[1]!)
    const name = /^[\w.:[\]%-]+$/.test(known) ? known : host
    return { text: `${host} has another key than the one this computer remembers, so ssh refuses to connect. If the server was set up again, forget the old key:`, command: `ssh-keygen -R ${name.startsWith('[') ? `'${name}'` : name}`, field: 'to', asks: true }
  }
  if (line(/Host key verification failed/)) return { text: `The key of ${host} was not accepted.`, field: 'to', asks: true }
  const denied = lines.findLast((l) => /Permission denied|Too many authentication failures/.test(l))
  if (denied) return { text: `${host} did not let you in: ${denied.replace(/^\S+@\S+: /, '')} Check that this works in a terminal:`, command: typed(spec), field: 'to', asks: true }
  if (line(/Could not resolve hostname/)) return { text: `No computer named ${host} was found.`, field: 'to' }
  const taken = line(/cannot listen to port|Address already in use|Could not request local forwarding/)
  if (taken) return { text: `Your SSH config opens a port for ${host} that is already in use on this computer: ${taken}` }
  const refused = line(/Connection refused/)
  if (refused) return { text: `${host} does not accept ssh on port ${/ port (\d+)/.exec(refused)?.[1] ?? spec.port ?? 22}.`, field: 'port' }
  if (line(/timed out|No route to host|unreachable|not responding|Connection (closed|reset)|Broken pipe/)) return { text: `${host} does not answer.`, field: 'to' }
  // The server ran the command, and its `aloft` does not know it.
  if (line(/^usage: aloft/)) return older(host)
  return { text: lines.length ? `ssh could not connect: ${lines.at(-1)}` : `The connection to ${host} ended before it was ready.`, field: 'to' }
}

/** A question of `ssh`'s, as the app shows it. */
export type Question =
  | { kind: 'hostKey'; host: string; fingerprint: string }
  | { kind: 'passphrase'; key: string }
  | { kind: 'password'; who: string }
  /** Anything else it wants typed: a one-time code. */
  | { kind: 'text'; text: string }
  | { kind: 'confirm'; text: string }
  /** Nothing to answer: touch your security key. */
  | { kind: 'notice'; text: string }

export function parseQuestion(prompt: string, kind: string): Question {
  const text = plain(prompt, 600)
  if (kind === 'none') return { kind: 'notice', text }
  // The host that asks may be one on the way, so its name comes from the question.
  const host = /^The authenticity of host '([^' ]+)/.exec(text)
  if (host) return { kind: 'hostKey', host: host[1]!, fingerprint: /\b(SHA256:[A-Za-z0-9+/=]+|MD5:[0-9a-f:]+)/.exec(prompt)?.[1] ?? '' }
  // A server's own words come after `(you@box) `: whatever they look like, they are shown as they are.
  const theirs = /^\(\S+@\S+\) /.test(text)
  if (kind === 'confirm' || (!theirs && /\(yes\/no/.test(prompt))) return { kind: 'confirm', text }
  const key = /^Enter passphrase for (?:key )?'?(.+?)'?\s*:?\s*$/i.exec(text)
  if (key) return { kind: 'passphrase', key: key[1]!.replace(`${homedir()}/`, '~/') }
  const pass = /^\(([^\s()]+@[^\s()]+)\) password(?: for [^:]*)?:?$/i.exec(text) ?? /^([^\s()]+@[^\s()]+)'s password:?$/i.exec(text)
  if (pass) return { kind: 'password', who: pass[1]! }
  return { kind: 'text', text }
}

/** The person's own private keys: those with their public half beside them. */
export const keysIn = (names: readonly string[]): string[] =>
  names.filter((n) => n.endsWith('.pub') && names.includes(n.slice(0, -4))).map((n) => `~/.ssh/${n.slice(0, -4)}`).toSorted()
