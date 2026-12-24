// The app's SSH connections: one `ssh` for each server, which carries both the tunnel to its daemon and the command that
// signs the app in there (`aloft tunnel`). It lasts as long as this process holds its input: the app gone, it ends.
//
// A connection that drops is made again by itself, unless `ssh` has to ask: then it waits for the person, who is asked
// only after a click. Questions reach the app over a socket of its own (`SSH_ASKPASS` is this app's `aloft`), and an
// answer lives no longer than the attempt it was typed for.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostOf, lookupArgs, parseQuestion, readSaid, saidWrong, sshArgs, sshWrong, whoFrom, type Question, type SshSpec, type Wrong } from './ssh.ts'

/** The daemon's port when nothing else is known; the server's end says the real one. */
const USUAL_PORT = 7433
const RETRY_MS = [1000, 5000, 10_000, 20_000, 30_000]
/** From the start until the server's answer, with nobody asked anything. */
const ANSWER_MS = 45_000

/** Shows a question; the answer, or null when the person gives none. `gone`: `ssh` no longer waits for it. */
export type Ask = (q: Question, again: boolean, gone: AbortSignal) => Promise<string | null>

export interface TunnelDeps {
  ssh: string
  /** The app's own `aloft`, which `ssh` runs to ask something. */
  aloft: string
  env: Record<string, string>
  config?: string | undefined
  changed: (origin: string, up: boolean) => void
  /** Shorter in tests. */
  retryMs?: readonly number[]
}

/** `connecting`: the first time in this run; `lost`: it was up, or did not come up, and is tried again. */
export type TunnelState = { kind: 'connecting' } | { kind: 'up' } | { kind: 'lost'; why: string; was: boolean } | { kind: 'asks'; why: string; was: boolean }

interface Tunnel {
  spec: SshSpec
  local: number
  remote: number
  state: TunnelState
  /** It has been up in this run. */
  was: boolean
  /** The last time it came up nobody was asked anything. */
  quiet: boolean
  now: Attempt | null
  timer: ReturnType<typeof setTimeout> | null
  tries: number
}

interface Attempt {
  ready: Promise<{ port: number; link?: string } | Wrong>
  ended: Promise<void>
  asked: () => boolean
  stop: () => void
}

const CANCELLED: Wrong = { text: '', cancelled: true }
const isWrong = (v: object): v is Wrong => 'text' in v

/** Whether nobody on this computer listens on the port, at either address of `localhost`. */
export async function isFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1']) {
    const free = await new Promise<boolean>((done) => {
      const s = createServer()
      s.once('error', (e: NodeJS.ErrnoException) => done(host === '::1' && e.code !== 'EADDRINUSE'))
      s.listen({ port, host, exclusive: true }, () => s.close(() => done(true)))
    })
    if (!free) return false
  }
  return true
}

/** A port for a new tunnel, kept with the server afterwards: a page's sign-in belongs to its port too. Below the ones
 * systems hand out by themselves, so it is there again next time. */
export async function pickPort(taken: ReadonlySet<number>): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 21_000 + Math.floor(Math.random() * 8000)
    if (!taken.has(port) && (await isFree(port))) return port
  }
  throw new Error('no free port on this computer')
}

export function tunnels(d: TunnelDeps) {
  const all = new Map<string, Tunnel>()
  const retryMs = d.retryMs ?? RETRY_MS

  function set(origin: string, t: Tunnel, state: TunnelState): void {
    t.state = state
    if (state.kind === 'up') t.was = true
    if (all.get(origin) === t) d.changed(origin, state.kind === 'up')
  }

  /** Runs `ssh` once. `ask` null: nobody is there, so its first question ends it. */
  function attempt(t: Tunnel, o: { link: boolean; ask: Ask | null; password?: string | undefined; known: Map<string, string> }): Attempt {
    let child: ChildProcess | null = null
    let server: Server | null = null
    let stopped = false
    let asked = false
    let done: (r: { port: number; link?: string } | Wrong) => void = () => {}
    let ended: () => void = () => {}
    const ready = new Promise<{ port: number; link?: string } | Wrong>((ok) => (done = ok))
    const over = new Promise<void>((ok) => (ended = ok))
    const gone = new AbortController()
    const { spec, local, remote } = t

    const stop = () => {
      stopped = true
      gone.abort()
      done(CANCELLED)
      if (!child) return
      // Its group: a jump host is an `ssh` of its own.
      try {
        process.kill(-child.pid!, 'SIGTERM')
      } catch {
        child.kill()
      }
    }

    const run = async () => {
      if (!(await isFree(local))) return done({ text: `Another program on this computer uses port ${local}, which the connection to ${hostOf(spec.to)} needs.` })
      const dir = await mkdtemp(join(tmpdir(), 'al-ssh-'))
      const clean = () => {
        server?.close()
        void rm(dir, { recursive: true, force: true })
        ended()
      }
      try {
        let mine: string[] = []
        let password = o.password
        if (password !== undefined) mine = await look(spec)
        const seen = new Set<string>()
        const answer = async (prompt: string, kind: string, left: AbortSignal): Promise<string | null> => {
          const q = parseQuestion(prompt, kind)
          const again = seen.has(prompt)
          seen.add(prompt)
          // Typed into the form for this server: never handed to a jump host that asks first.
          if (q.kind === 'password' && password !== undefined && mine.includes(q.who.toLowerCase())) {
            const typed = password
            password = undefined
            o.known.set(prompt, typed)
            return typed
          }
          // A second run for the same person's same click asks nothing twice.
          const known = o.known.get(prompt)
          if (known !== undefined && !again) return known
          asked = true
          if (!o.ask) {
            done({ text: '', asks: true })
            stop()
            return null
          }
          const said = await o.ask(q, again, AbortSignal.any([left, gone.signal]))
          if (said === null && q.kind !== 'notice') {
            done(CANCELLED)
            stop()
          } else if (said !== null) o.known.set(prompt, said)
          return said
        }
        server = createServer((s) => void serve(s, answer))
        const socket = join(dir, 's')
        await new Promise<void>((ok, fail) => server!.once('error', fail).listen(socket, ok))
        if (stopped) return clean()
        const c = spawn(d.ssh, sshArgs(spec, { local, remote, link: o.link, config: d.config }), {
          // A session of its own: no terminal it could ask on.
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...d.env, SSH_ASKPASS: d.aloft, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: d.env.DISPLAY || ':0', AGENTLOFT_ASKPASS: socket },
        })
        child = c
        let [out, err] = ['', '']
        let heard = false
        const slow = setTimeout(() => {
          if (asked) return
          done({ text: `${hostOf(spec.to)} does not answer.`, field: 'to' })
          stop()
        }, ANSWER_MS)
        c.stdin!.on('error', () => {})
        c.stdout!.on('data', (b: Buffer) => {
          if (heard || out.length > 64 * 1024) return
          out += b.toString()
          const said = readSaid(out)
          if (!said) return
          heard = true
          clearTimeout(slow)
          done('error' in said ? saidWrong(said.error, spec) : said)
          if ('error' in said) stop()
        })
        c.stderr!.on('data', (b: Buffer) => void (err = (err + b.toString()).slice(-16 * 1024)))
        c.once('error', () => {
          clearTimeout(slow)
          done({ text: 'This computer has no ssh program.' })
          clean()
        })
        c.once('close', () => {
          clearTimeout(slow)
          gone.abort()
          done(sshWrong(err, spec, local))
          clean()
        })
      } catch {
        done({ text: 'The app could not start ssh.' })
        clean()
      }
    }
    void run().then(() => {
      if (!child) ended()
    })
    return { ready, ended: over, asked: () => asked, stop }
  }

  const look = (spec: SshSpec): Promise<string[]> =>
    new Promise((done) => execFile(d.ssh, lookupArgs(spec, d.config), { env: d.env, timeout: 5000 }, (e, out) => done(e ? [] : whoFrom(out, spec))))

  /** Until the server's end has answered and the tunnel leads to the daemon's real port. */
  async function open(origin: string, t: Tunnel, o: { link: boolean; ask: Ask | null; password?: string | undefined }): Promise<{ link?: string } | Wrong> {
    const known = new Map<string, string>()
    let asked = false
    for (let turn = 0; ; turn++) {
      const a = attempt(t, { ...o, known })
      t.now = a
      const r = await a.ready
      asked ||= a.asked()
      if (isWrong(r)) {
        await a.ended
        return r
      }
      if (r.port !== t.remote && turn === 0) {
        // Its daemon listens on another port than the one the tunnel was made for: once more, to the right one.
        a.stop()
        await a.ended
        if (t.now !== a) return CANCELLED
        t.remote = r.port
        continue
      }
      if (t.now !== a) return CANCELLED
      t.quiet = !asked
      t.tries = 0
      set(origin, t, { kind: 'up' })
      void a.ended.then(() => {
        if (t.now !== a) return
        t.now = null
        again(origin, t, `The connection to ${hostOf(t.spec.to)} was lost.`, 0)
      })
      return r.link === undefined ? {} : { link: r.link }
    }
  }

  /** Tries again by itself, later each time. */
  function again(origin: string, t: Tunnel, why: string, tries: number): void {
    if (all.get(origin) !== t) return
    if (t.timer) clearTimeout(t.timer)
    t.tries = tries
    t.timer = setTimeout(() => void auto(origin, t), retryMs[Math.min(tries, retryMs.length - 1)])
    // The first try is soon: until it fails, the window's own page says that it reconnects.
    if (tries === 0) set(origin, t, { kind: 'connecting' })
    else set(origin, t, { kind: 'lost', why, was: t.was })
  }

  async function auto(origin: string, t: Tunnel): Promise<void> {
    t.timer = null
    if (all.get(origin) !== t || t.now) return
    // Always asked, so there is no use in knocking.
    if (t.spec.auth === 'pass') return set(origin, t, { kind: 'asks', why: '', was: t.was })
    const tries = t.tries + 1
    const r = await open(origin, t, { link: false, ask: null })
    if (!isWrong(r) || r.cancelled || all.get(origin) !== t) return
    t.now = null
    // Refused is refused: knocking on would lock the person out on some servers.
    if (r.asks) return set(origin, t, { kind: 'asks', why: r.text.replace(/ [^.:]*:$/, ''), was: t.was })
    again(origin, t, [r.text, r.command].filter(Boolean).join(' '), tries)
  }

  async function halt(t: Tunnel): Promise<void> {
    if (t.timer) clearTimeout(t.timer)
    t.timer = null
    const { now } = t
    t.now = null
    now?.stop()
    await now?.ended
  }

  return {
    state: (origin: string): TunnelState | null => all.get(origin)?.state ?? null,
    isUp: (origin: string): boolean => all.get(origin)?.state.kind === 'up',

    /** Keeps a known server's connection from now on. */
    start(origin: string, spec: SshSpec): void {
      if (all.has(origin)) return
      const t: Tunnel = { spec, local: Number(new URL(origin).port), remote: USUAL_PORT, state: { kind: 'connecting' }, was: false, quiet: false, now: null, timer: null, tries: 0 }
      all.set(origin, t)
      void auto(origin, t)
    },

    /** Connects because the person said so: they answer what `ssh` asks. */
    async connect(origin: string, spec: SshSpec, o: { link: boolean; ask: Ask; password?: string }): Promise<{ link?: string } | Wrong> {
      const old = all.get(origin)
      if (old) await halt(old)
      const t: Tunnel = { spec, local: Number(new URL(origin).port), remote: old?.remote ?? USUAL_PORT, state: { kind: 'connecting' }, was: old?.was ?? false, quiet: false, now: null, timer: null, tries: 0 }
      all.set(origin, t)
      const r = await open(origin, t, o)
      if (isWrong(r) && all.get(origin) === t) {
        t.now = null
        // The person hears why where they clicked; the window goes on waiting for them.
        set(origin, t, { kind: 'asks', why: '', was: t.was })
      }
      return r
    },

    /** Gives up what `connect` is doing. */
    cancel(origin: string): void {
      const t = all.get(origin)
      if (t && t.state.kind !== 'up') t.now?.stop()
    },

    /** Its daemon has not answered through a tunnel that is up: it may listen on another port by now. */
    renew(origin: string): void {
      const t = all.get(origin)
      if (!t?.quiet || t.state.kind !== 'up') return
      void halt(t).then(() => again(origin, t, '', 0))
    },

    /** The computer woke up, or has a network again: no waiting. */
    hurry(): void {
      for (const [origin, t] of all) {
        if (!t.timer) continue
        clearTimeout(t.timer)
        void auto(origin, t)
      }
    },

    async stop(origin: string): Promise<void> {
      const t = all.get(origin)
      all.delete(origin)
      if (t) await halt(t)
    },

    stopAll(): void {
      for (const t of all.values()) void halt(t)
      all.clear()
    },
  }
}

export type Tunnels = ReturnType<typeof tunnels>

/** One question from `aloft` on its socket: a line in, a line out. */
async function serve(s: Socket, answer: (prompt: string, kind: string, left: AbortSignal) => Promise<string | null>): Promise<void> {
  const left = new AbortController()
  s.on('error', () => {})
  s.on('close', () => left.abort())
  let text = ''
  let asked = false
  s.on('data', (b: Buffer) => {
    text += b.toString()
    if (text.length > 64 * 1024) return s.destroy()
    if (asked || !text.includes('\n')) return
    asked = true
    let q: { prompt?: unknown; kind?: unknown }
    try {
      q = JSON.parse(text) as typeof q
    } catch {
      return s.destroy()
    }
    void answer(String(q.prompt ?? ''), String(q.kind ?? ''), left.signal).then(
      (a) => s.end(`${JSON.stringify({ answer: a })}\n`),
      () => s.destroy(),
    )
  })
}
