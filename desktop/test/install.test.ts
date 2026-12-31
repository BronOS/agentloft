// Installing on a server: the server's command run by a real `sh` against a stand-in package, what the app reads from it,
// and the packages the app carries or downloads. Never this machine's own services: `loginctl` is a stand-in too, and
// the package's `aloft` installs nothing.

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installing, type Progress } from '../src/main/installing.ts'
import { packages } from '../src/main/packages.ts'
import { nameIn, installWrong, platformOf, readTold, remoteCommand, type Bare } from '../src/main/ssh.ts'
import { tunnels, type Installer } from '../src/main/tunnels.ts'

const ID = 'a1'.repeat(16)
const SAID = `{"aloftTunnel":1,"port":7433,"install":"${ID}","link":"http://localhost:7433/open#k"}`
/** What a shell would change, if it touched it. */
const PASSWORD = " a'b\\n$HOME `x` \"%s\" -n "
const linux = process.platform === 'linux'
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function rig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'al-ins-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = (...p: string[]) => join(dir, ...p)
  const put = (path: string, text: string, mode = 0o700) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text, { mode })
  }
  put(at('path/loginctl'), `#!/bin/sh\necho "$*" >> "${at('loginctl')}"\n[ "$1" = show-user ] && echo "Linger=$(cat "${at('linger')}")"\nexit 0\n`)
  // The real one would find the real `loginctl`.
  put(at('path/sudo'), `#!/bin/sh\nset +x; env >> "${at('seen')}"\necho "$*" >> "${at('sudo')}"\nif [ "$1" = -n ]; then [ -f "${at('sudoer')}" ] || exit 1\nelse IFS= read -r p; [ "$p" = "$(cat "${at('password')}")" ] || { echo "Sorry, try again."; exit 1; }; [ ! -f "${at('nobody')}" ] || { cat "${at('nobody')}"; exit 1; }; fi\necho yes > "${at('linger')}"\n`)
  put(at('password'), PASSWORD)
  put(at('linger'), 'yes')
  const data = at('home/.local/share/agentloft')
  // What the real one does, without a service: goes to its place, and answers from there.
  put(at('pkg/agentloft/aloft'), `#!/bin/sh
T=$(dirname "$0")
if [ "$1" = service ]; then
  echo "$*" >> "${at('installs')}"
  [ -f "${at('refuses')}" ] && { echo "installing"; echo "aloft: systemctl reenable failed: no bus" >&2; exit 1; }
  mv "$T" "${data}/versions/$(cat "$T/VERSION")"
else
  echo '${SAID}'; exec cat >/dev/null
fi
`)
  put(at('pkg/agentloft/VERSION'), '0.1.0-test\n')
  execFileSync('tar', ['-czf', at('p.tar.gz'), '-C', at('pkg'), 'agentloft'])
  const pkg = { path: at('p.tar.gz'), size: statSync(at('p.tar.gz')).size, sha256: sha(readFileSync(at('p.tar.gz'))) }
  const env = { HOME: at('home'), PATH: `${at('path')}:/usr/bin:/bin` }
  mkdirSync(at('home'))
  /** The server's command, with `say` for its input; ends with its output. */
  const run = (say: (line: string) => Buffer | string | null) =>
    new Promise<string>((done) => {
      const c = spawn('sh', ['-c', remoteCommand(true)], { env, stdio: ['pipe', 'pipe', 'ignore'] })
      let out = ''
      let told = false
      c.stdin.on('error', () => {})
      c.stdout.on('data', (b: Buffer) => {
        out += b.toString()
        const bare = /^aloftTunnel (?:missing|old) .*\n/m.exec(out)
        if (bare && !told) {
          told = true
          const s = say(bare[0])
          if (s === null) c.stdin.end()
          else c.stdin.write(s)
        }
        if (out.includes(SAID)) c.stdin.end()
      })
      c.once('close', () => done(out))
    })
  const send = (p = pkg) => Buffer.concat([Buffer.from(`${p.size} ${p.sha256}\n`), readFileSync(p.path)])
  const versions = () => (existsSync(join(data, 'versions')) ? readdirSync(join(data, 'versions')) : [])
  return { at, put, data, pkg, env, run, send, versions }
}

test('the server’s command unpacks what it is sent, installs it and goes on as the server’s end', { skip: !linux }, async (t) => {
  const r = rig(t)
  const lines = (await r.run(() => r.send())).trim().split('\n')
  const bare = readTold(lines[0]!)
  assert.ok(bare?.kind === 'bare' && !bare.bare.old && bare.bare.system === 'Linux')
  assert.deepEqual(lines.slice(1).map((l) => readTold(l)?.kind ?? l), ['copied', 'stays', 'has', SAID])
  assert.match(lines.at(-2)!, /^aloftTunnel has 0\.1\.0-test Linux /, 'the new one')
  assert.deepEqual(r.versions(), ['0.1.0-test'], 'nothing else is left')
  assert.equal(statSync(r.data).mode & 0o777, 0o700, 'the daemon refuses another')
  assert.equal(readFileSync(r.at('installs'), 'utf8'), 'service install --restart\n')
  assert.match(readFileSync(r.at('loginctl'), 'utf8'), /^enable-linger\n/)
  assert.equal(existsSync(r.at('sudo')), false, 'not needed')
})

test('where the account may not allow it to stay, sudo does if it asks for no password', { skip: !linux }, async (t) => {
  const stays = async (sudoer: boolean) => {
    const r = rig(t)
    r.put(r.at('linger'), 'no')
    if (sudoer) r.put(r.at('sudoer'), '')
    // The empty line: not now.
    const told = (await r.run(() => Buffer.concat([r.send(), Buffer.from('\n')]))).split('\n').map((l) => readTold(l)).find((x) => x?.kind === 'stays')
    assert.match(readFileSync(r.at('sudo'), 'utf8'), /^-n loginctl enable-linger \S+\n/)
    return told?.kind === 'stays' && told.stays
  }
  assert.equal(await stays(true), true)
  assert.equal(await stays(false), false)
})

test('a password typed for sudo is tried as it is, in no argument, until it is right, refused or not now', { skip: !linux }, async (t) => {
  const go = async (typed: (string | null)[], nobody = '') => {
    const r = rig(t)
    r.put(r.at('linger'), 'no')
    if (nobody) r.put(r.at('nobody'), nobody)
    // The rig's own server, reached by a stand-in `ssh`.
    r.put(r.at('ssh'), `#!/bin/sh\ncase " $* " in *" -G "*) exit 0;; esac\nfor c; do :; done\nexec sh -c "$c" 2>>"${r.at('seen')}"\n`)
    const tun = tunnels({ ssh: r.at('ssh'), aloft: '/bin/false', env: { ...r.env, p: 'exported', SHELLOPTS: 'xtrace' }, changed: () => {} })
    const asked: string[] = []
    const i = installing({
      spec: { to: `you@${typed.length}${nobody.length}`, auth: 'auto' },
      tell: () => {},
      ask: async (q, again) => (q.kind === 'sudo' ? (asked.push(again ? 'again' : 'first'), typed[asked.length - 1]!) : 'yes'),
      packages: { has: async () => true, here: async () => r.pkg, download: async () => assert.fail() },
    })
    const o = 'http://box.localhost:28131'
    const got = await tun.connect(o, { to: 'box', auth: 'auto' }, { link: true, ask: async () => null, installer: i.installer })
    await tun.stop(o)
    assert.ok('port' in got, JSON.stringify(got))
    // What sudo was run with, and all the shell said.
    assert.doesNotMatch(readFileSync(r.at('sudo'), 'utf8') + readFileSync(r.at('seen'), 'utf8'), /`x`|wrong/)
    return { asked, stay: i.end(null).stay, linger: readFileSync(r.at('linger'), 'utf8').trim() }
  }
  assert.deepEqual(await go(['wrong', PASSWORD]), { asked: ['first', 'again'], stay: false, linger: 'yes' })
  assert.deepEqual(await go([null]), { asked: ['first'], stay: false, linger: 'no' }, 'not now')
  assert.deepEqual(await go([PASSWORD], 'you is not in the sudoers file.'), { asked: ['first'], stay: true, linger: 'no' }, 'sudo is not for this account')
  assert.deepEqual(await go([PASSWORD], 'Could not enable linger: Read-only file system'), { asked: ['first'], stay: true, linger: 'no' }, 'the password was right')
})

test('one too old for this app is updated, and one that is not is just used', { skip: !linux }, async (t) => {
  const r = rig(t)
  const aloft = join(r.data, 'bin/aloft')
  r.put(aloft, `#!/bin/sh\necho "$*" >> "${r.at('old')}"\necho "usage: aloft" >&2\nexit 2\n`)
  const out = await r.run(() => r.send())
  assert.match(out, /^aloftTunnel has none Linux .*\naloftTunnel old Linux/, 'one with no version beside it')
  assert.ok(out.includes(SAID))
  assert.equal(readFileSync(r.at('old'), 'utf8'), 'tunnel --needs 1 --link\n')
  assert.equal(readFileSync(r.at('installs'), 'utf8'), 'service install --restart\n')
  r.put(aloft, `#!/bin/sh\necho '${SAID}'; exec cat >/dev/null\n`)
  assert.deepEqual((await r.run(() => assert.fail('nothing to install'))).split('\n').slice(1), [SAID, ''])
})

/** A release on the rig's server, as an install leaves it: `bin/aloft` is a link into its folder. */
function runs(r: ReturnType<typeof rig>, version: string, said = SAID) {
  r.put(join(r.data, 'versions', version, 'VERSION'), `${version}\n`)
  r.put(join(r.data, 'versions', version, 'aloft'), `#!/bin/sh\necho '${said}'; exec cat >/dev/null\n`)
  mkdirSync(join(r.data, 'bin'), { recursive: true })
  symlinkSync(join('../versions', version, 'aloft'), join(r.data, 'bin/aloft'))
}

test('a server says which release it has, and an update goes beside the tunnel, which stays up', { skip: !linux }, async (t) => {
  const r = rig(t)
  runs(r, '0.0.9-old')
  const { tun, origin, got } = await through(t, r, { offer: async () => assert.fail('it works with this app') })
  assert.ok('port' in got)
  assert.equal(tun.has(origin)?.release, '0.0.9-old')

  const told: Progress[] = []
  const update = (o: { own?: string; pkg?: typeof r.pkg; signal?: AbortSignal; here?: () => Promise<typeof r.pkg> } = {}) => {
    const i = installing({
      spec: { to: 'box', auth: 'auto' },
      own: o.own ?? '0.1.0-test',
      update: { was: '0.0.9', comes: '0.1.0' },
      tell: (p) => told.push(p),
      ask: async (q) => (q.kind === 'sudo' ? null : assert.fail('the yes was given')),
      packages: { has: async () => true, here: o.here ?? (async () => o.pkg ?? r.pkg), download: async () => assert.fail() },
    })
    return tun.update(origin, { ask: async () => null, signal: o.signal ?? new AbortController().signal, installer: i.installer }).then((x) => i.end('text' in x ? x : null).wrong)
  }
  const asBefore = (why: string) => {
    assert.ok(tun.isUp(origin), why)
    assert.equal(tun.has(origin)?.release, '0.0.9-old', why)
    assert.deepEqual(r.versions(), ['0.0.9-old'], why)
  }
  assert.equal((await update({ pkg: { ...r.pkg, sha256: '0'.repeat(64) } }))?.step, 'copy')
  asBefore('not what was sent')
  const cancel = new AbortController()
  assert.equal((await update({ signal: cancel.signal, here: async () => (cancel.abort(), r.pkg) }))?.cancelled, true)
  asBefore('given up')
  r.put(r.at('refuses'), '')
  assert.equal((await update())?.step, 'start')
  asBefore('it did not start')
  rmSync(r.at('refuses'))
  rmSync(r.at('installs'))
  assert.equal(await update({ own: '0.0.9-other' }), null, 'another app has brought it meanwhile')
  assert.equal(existsSync(r.at('installs')), false)
  asBefore('nothing to bring')

  told.length = 0
  assert.equal(await update(), null)
  assert.deepEqual(told.filter((p) => 'state' in p && p.state === 'done').map((p) => p.step), ['copy', 'start', 'signin'])
  assert.equal(readFileSync(r.at('installs'), 'utf8'), 'service install --restart\n')
  assert.ok(tun.isUp(origin))
  assert.equal(tun.has(origin)?.release, '0.1.0-test')
})

test('an update never goes to another agentloft than the one the app signed in to', { skip: !linux }, async (t) => {
  const r = rig(t)
  runs(r, '0.0.9-old')
  const { tun, origin } = await through(t, r, {})
  r.put(join(r.data, 'versions/0.0.9-old/aloft'), `#!/bin/sh\necho '${SAID.replace(ID, 'c3'.repeat(16))}'; exec cat >/dev/null\n`)
  const installer = { offer: async () => assert.fail('not asked') } as unknown as Installer
  const got = await tun.update(origin, { ask: async () => null, signal: new AbortController().signal, installer })
  assert.match('text' in got ? got.text : '', /^box leads to another agentloft/)
  assert.deepEqual(r.versions(), ['0.0.9-old'])
})

test('an update sends nothing to a server that does not say it is the one, on an older release', async (t) => {
  const M = 'Linux x86_64 glibc 2.35 systemd'
  const has = (v: string) => `aloftTunnel has ${v} ${M}`
  const other = SAID.replace(ID, 'c3'.repeat(16))
  const go = async (...lines: string[]) => {
    const r = rig(t)
    const ssh = (...said: string[]) => r.put(r.at('ssh'), `#!/bin/sh\ncase " $* " in *" -G "*) exit 0;; esac\nprintf '%s\\n' ${said.map((l) => `'${l}'`).join(' ')}\nread -r n h && echo "$n" >> "${r.at('sent')}"\nexec cat >/dev/null\n`)
    ssh(has('0.0.9-old'), SAID)
    const { tun, origin, got } = await through(t, r, {})
    assert.ok('port' in got)
    ssh(...lines)
    const told: Progress[] = []
    const i = installing({
      spec: { to: 'box', auth: 'auto' },
      own: '0.1.0-test',
      update: { was: '0.0.9', comes: '0.1.0' },
      tell: (p) => told.push(p),
      ask: async () => 'yes',
      packages: { has: async () => true, here: async () => null, download: async () => ({ failed: 'it was downloaded' }) },
    })
    const said = await tun.update(origin, { ask: async () => null, signal: new AbortController().signal, installer: i.installer })
    assert.equal(existsSync(r.at('sent')), false, 'nothing sent')
    assert.ok(tun.isUp(origin))
    assert.equal(tun.has(origin)?.release, lines.includes(SAID) ? readHas(lines[0]!) : '0.0.9-old', 'what another says is not this one’s')
    return { text: 'text' in said ? said.text : 'done', began: told.length > 0 }
  }
  const readHas = (l: string) => { const x = readTold(l); return x?.kind === 'has' ? x.has.release : undefined }
  const old = `aloftTunnel old ${M}`
  assert.deepEqual(await go(has('0.0.9-old'), SAID, old), { text: 'This computer needs the internet for it once; box does not. Nothing was changed there.', began: true }, 'the right one gets that far')
  for (const [lines, why] of [
    [[`aloftTunnel missing ${M}`], /^box has no agentloft any more/],
    [[has('0.0.9-old'), old], /^The agentloft on box is older than this app/],
    [[has('0.0.9-old'), other, old], /^box leads to another agentloft/],
    [[has('none'), SAID, old], /^The agentloft on box is not a release/],
    [[has('7-x'), SAID, old], /^The agentloft on box is not a release/],
    [[has('0.2.0-new'), SAID, old], /^done$/],
  ] as [string[], RegExp][]) {
    const got = await go(...lines)
    assert.match(got.text, why)
    assert.equal(got.began, false, String(why))
  }
})

test('nothing stays behind of an install that did not finish', { skip: !linux }, async (t) => {
  const r = rig(t)
  const last = (out: string) => readTold(out.trim().split('\n').at(-1)!)
  assert.equal(last(await r.run(() => null))?.kind, 'bare', 'a no')
  assert.deepEqual(r.versions(), [])
  assert.deepEqual(last(await r.run(() => r.send({ ...r.pkg, sha256: '0'.repeat(64) }))), { kind: 'failed', at: 'sum', why: '' })
  // The connection gone in the middle of it.
  const cut = spawn('sh', ['-c', remoteCommand(true)], { env: r.env, stdio: ['pipe', 'ignore', 'ignore'] })
  cut.stdin.end(r.send().subarray(0, 200))
  await new Promise((done) => cut.once('close', done))
  r.put(r.at('refuses'), '')
  assert.deepEqual(last(await r.run(() => r.send())), { kind: 'failed', at: 'install', why: 'systemctl reenable failed: no bus' })
  assert.deepEqual(r.versions(), [])
})

const bare: Bare = { old: false, system: 'Linux', machine: 'x86_64', glibc: [2, 35], systemd: true }

test('what a server says of itself is read strictly, and decides the package', () => {
  assert.deepEqual(readTold('aloftTunnel missing Linux x86_64 glibc 2.35 systemd\r'), { kind: 'bare', bare })
  assert.deepEqual(readTold('aloftTunnel old Darwin arm64 none none'), { kind: 'bare', bare: { old: true, system: 'Darwin', machine: 'arm64', glibc: null, systemd: false } })
  const { old: _, ...machine } = bare
  assert.deepEqual(readTold('aloftTunnel has 0.12.1-1a2b3c4d5e6f Linux x86_64 glibc 2.35 systemd'), { kind: 'has', has: { release: '0.12.1-1a2b3c4d5e6f', ...machine } })
  assert.deepEqual(readTold('aloftTunnel has none Linux x86_64 glibc 2.35 systemd'), { kind: 'has', has: { release: null, ...machine } })
  for (const no of ['aloftTunnel has', 'aloftTunnel has $(x) Linux x86_64 none systemd', 'aloftTunnel has Linux x86_64 none systemd']) assert.equal(readTold(no), null, no)
  assert.deepEqual(readTold('aloftTunnel sudo again you'), { kind: 'sudo', again: true, user: 'you' })
  assert.deepEqual(readTold('aloftTunnel sudo ask ann@corp.example'), { kind: 'sudo', again: false, user: 'ann@corp.example' })
  assert.deepEqual(readTold('aloftTunnel stays Linger=no you'), { kind: 'stays', stays: false, user: 'you' })
  assert.deepEqual(readTold('aloftTunnel stays  $(x)'), { kind: 'stays', stays: false, user: '$(x)' })
  assert.equal(nameIn('$(x)'), '"$USER"', 'never put into a command')
  assert.equal(nameIn('ann@corp.example'), 'ann@corp.example')
  for (const no of ['', 'aloftTunnel missing', 'x aloftTunnel copied', 'aloftTunnel failed']) assert.equal(readTold(no), null)
  const box = { to: 'you@box', auth: 'auto' as const }
  const on = (b: Partial<Bare>) => platformOf({ ...bare, ...b }, box)
  assert.equal(on({}), 'linux-x86_64')
  assert.equal(on({ machine: 'aarch64', glibc: [2, 28] }), 'linux-aarch64')
  assert.equal(on({ glibc: [3, 0] }), 'linux-x86_64')
  for (const [no, why] of [[{ glibc: [2, 27] }, /glibc 2\.28/], [{ glibc: null }, /glibc/], [{ machine: 'riscv64' }, /Intel/], [{ systemd: false }, /systemd/], [{ system: 'Darwin' }, /another Mac/], [{ system: 'FreeBSD' }, /needs Linux/]] as [Partial<Bare>, RegExp][]) {
    const w = on(no)
    assert.ok(typeof w === 'object' && why.test(w.text) && w.text.startsWith('box has no agentloft'), JSON.stringify(w))
  }
  assert.equal(installWrong('copy', 'head: write error: No space left on device', box).title, 'box has no room for it')
})

/** An `ssh` that runs the server's command here, unless the rig has one of its own. */
/** A name for the box at a port that nothing uses here now: these files run at the same time, beside other programs. */
async function freeOrigin(): Promise<string> {
  const s = createServer().listen(0, '127.0.0.1')
  await new Promise((up) => s.once('listening', up))
  const { port } = s.address() as AddressInfo
  await new Promise((shut) => s.close(shut))
  return `http://box.localhost:${port}`
}

async function through(t: TestContext, r: ReturnType<typeof rig>, installer: Partial<Installer>, before?: { origin: string; install: string }) {
  if (!existsSync(r.at('ssh'))) r.put(r.at('ssh'), `#!/bin/sh\ncase " $* " in *" -G "*) exit 0;; esac\nfor c; do :; done\nexec sh -c "$c"\n`)
  const tun = tunnels({ ssh: r.at('ssh'), aloft: '/bin/false', env: r.env, changed: () => {}, answerMs: 1500 })
  const origin = before?.origin ?? await freeOrigin()
  t.after(() => tun.stop(origin))
  const heard: string[] = []
  const all: Installer = {
    offer: async () => r.pkg,
    copying: (n, of) => heard.push(`${n === of ? 'all' : 'some'}`),
    copied: () => heard.push('copied'),
    sudo: async () => null,
    stops: (user) => heard.push(`stops ${!!user}`),
    started: () => heard.push('started'),
    ...installer,
  }
  const got = await tun.connect(origin, { to: 'box', auth: 'auto' }, { link: true, ask: async () => null, install: before?.install, installer: all })
  return { got, heard, tun, origin }
}

test('one connection installs and is then the tunnel; a new installation is taken for what it is', { skip: !linux }, async (t) => {
  const r = rig(t)
  r.put(r.at('linger'), 'no')
  const { got, heard, tun, origin } = await through(t, r, {}, { origin: await freeOrigin(), install: 'b2'.repeat(16) })
  assert.deepEqual(got, { port: 7433, install: ID, link: 'http://localhost:7433/open#k' })
  assert.deepEqual(heard, ['all', 'copied', 'stops true', 'started'])
  assert.ok(tun.isUp(origin))
})

test('lines that arrive together are all heard', async (t) => {
  const r = rig(t)
  r.put(r.at('ssh'), `#!/bin/sh\ncase " $* " in *" -G "*) exit 0;; esac\necho 'aloftTunnel missing Linux x86_64 glibc 2.35 systemd'\nread -r n h; head -c "$n" >/dev/null\nprintf '%s\\n' 'aloftTunnel copied' 'aloftTunnel stays Linger=no you' '${SAID}'\nexec cat >/dev/null\n`)
  const heard: string[] = []
  const tun = tunnels({ ssh: r.at('ssh'), aloft: '/bin/false', env: r.env, changed: () => {}, answerMs: 1500 })
  const origin = await freeOrigin()
  t.after(() => tun.stop(origin))
  const installer: Installer = { offer: async () => r.pkg, copying: () => {}, copied: () => heard.push('copied'), sudo: async () => null, stops: (u) => heard.push(String(u)), started: () => heard.push('started') }
  await tun.connect(origin, { to: 'box', auth: 'auto' }, { link: true, ask: async () => null, installer })
  assert.deepEqual(heard, ['copied', 'you', 'started'])
})

test('a no, a wrong and a failure there each end the connection', { skip: !linux }, async (t) => {
  const r = rig(t)
  const no = await through(t, r, { offer: async () => null })
  assert.ok('cancelled' in no.got)
  assert.deepEqual((await through(t, r, { offer: async () => ({ text: 'no' }) })).got, { text: 'no' })
  assert.deepEqual(r.versions(), [])
  r.put(r.at('refuses'), '')
  const failed = await through(t, r, {})
  assert.deepEqual(failed.got, { title: 'It could not be started on box', text: 'systemctl reenable failed: no bus', step: 'start' })
  assert.deepEqual(r.versions(), [])
})

test('a package is the one this app knows, carried or downloaded once, or none', async (t) => {
  const r = rig(t)
  const whole = readFileSync(r.pkg.path)
  let serve: Buffer | null = whole
  let asked = 0
  const s = createServer((q, a) => {
    asked++
    if (!serve || q.url !== '/v1/agentloft-linux-aarch64.tar.gz') return void a.writeHead(404).end()
    a.writeHead(200, { 'content-length': serve.length }).end(serve)
  })
  await new Promise<void>((up) => s.listen(0, '127.0.0.1', up))
  t.after(() => s.close())
  const make = () => packages({ carried: r.at('carried'), cache: r.at('cache'), from: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, fetch: (u, i) => fetch(u, i) })
  const p = make()
  const signal = new AbortController().signal
  const got = () => p.download('linux-aarch64', signal, () => {})
  assert.equal(await p.has('linux-aarch64'), false)
  assert.deepEqual(await got(), { failed: 'This app does not know that package' })
  assert.equal(asked, 0)

  const line = `${r.pkg.sha256}  agentloft-linux-aarch64.tar.gz\n`
  r.put(r.at('carried/agentloft-linux-aarch64.tar.gz.sha256'), line)
  assert.equal(await p.here('linux-aarch64'), null)
  serve = Buffer.concat([whole, Buffer.from('x')])
  assert.deepEqual(await got(), { failed: 'What GitHub sent is not the package' })
  serve = null
  assert.deepEqual(await got(), { failed: 'GitHub answered 404' })
  assert.deepEqual(readdirSync(r.at('cache')), [], 'nothing half')
  serve = whole
  const down = await got()
  assert.deepEqual(down, { path: r.at('cache/agentloft-linux-aarch64.tar.gz'), size: whole.length, sha256: r.pkg.sha256 })
  assert.deepEqual(await make().here('linux-aarch64'), down, 'kept')
  writeFileSync(r.at('cache/agentloft-linux-aarch64.tar.gz'), 'changed')
  assert.equal(await p.here('linux-aarch64'), null, 'looked at each time')
  writeFileSync(r.at('carried/agentloft-linux-aarch64.tar.gz'), whole)
  assert.equal((await p.here('linux-aarch64'))?.path, r.at('carried/agentloft-linux-aarch64.tar.gz'))
  const off = packages({ carried: r.at('carried'), cache: r.at('cache'), from: 'http://127.0.0.1:1', fetch: (u, i) => fetch(u, i) })
  assert.deepEqual(await off.download('linux-aarch64', signal, () => {}), { failed: 'GitHub did not answer' })
})

test('a download and a copy that stand still are given up', async (t) => {
  const r = rig(t)
  const s = createServer((_, a) => void a.writeHead(200, { 'content-length': 100 }).write('x'))
  await new Promise<void>((up) => s.listen(0, '127.0.0.1', up))
  t.after(() => (s.closeAllConnections(), s.close()))
  r.put(r.at('carried/agentloft-linux-x86_64.tar.gz.sha256'), `${r.pkg.sha256}  x\n`)
  const p = packages({ carried: r.at('carried'), cache: r.at('cache'), from: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, stallMs: 80, fetch: (u, i) => fetch(u, i) })
  assert.deepEqual(await p.download('linux-x86_64', new AbortController().signal, () => {}), { failed: 'The download was cut off' })

  const big = r.at('big')
  writeFileSync(big, Buffer.alloc(1 << 20))
  // It answers for a tunnel before it has the package: not believed.
  r.put(r.at('ssh'), `#!/bin/sh\ncase " $* " in *" -G "*) exit 0;; esac\necho 'aloftTunnel missing Linux x86_64 glibc 2.35 systemd'\nread -r n h\necho '${SAID}'\nsleep 5\n`)
  const tun = tunnels({ ssh: r.at('ssh'), aloft: '/bin/false', env: r.env, changed: () => {}, stallMs: 150 })
  const installer: Installer = { offer: async () => ({ path: big, size: 1 << 20, sha256: 'x' }), copying: () => {}, copied: () => {}, sudo: async () => null, stops: () => {}, started: () => {} }
  const origin = await freeOrigin()
  const got = await tun.connect(origin, { to: 'box', auth: 'auto' }, { link: true, ask: async () => null, installer })
  await tun.stop(origin)
  assert.deepEqual(got, { title: 'It could not be copied to box', text: 'It stopped taking the copy.', step: 'copy' })
})

test('a server that ends programs at logout is told of, by the next try too', async () => {
  const told: Progress[] = []
  const one = () => installing({ spec: { to: 'you@far', auth: 'auto' }, tell: (p) => told.push(p), ask: async () => 'yes', packages: { has: async () => true, here: async () => ({ path: '', size: 1, sha256: '' }), download: async () => assert.fail() } })
  const first = one()
  await first.installer.offer(bare, new AbortController().signal)
  first.installer.stops('you')
  first.installer.started()
  assert.equal(first.end({ text: 'no sign-in' }).stay, false)
  assert.deepEqual(one().end(null), { wrong: null, stay: true })
  assert.deepEqual(told.at(-1), { step: 'end', wrong: null, stops: 'you' })
  assert.deepEqual(one().end(null), { wrong: null, stay: false }, 'once')
})

test('the page is asked before anything, and hears the steps there are', async () => {
  const told: Progress[] = []
  const asked: unknown[] = []
  const store = { has: async () => true, here: async () => null, download: async () => ({ failed: 'GitHub did not answer' }) }
  const it = (yes: boolean, has = true) =>
    installing({ spec: { to: 'you@box', auth: 'auto' }, packages: { ...store, has: async () => has }, tell: (p) => told.push(p), ask: async (q) => (asked.push(q), yes ? 'yes' : null) })
  const gone = new AbortController().signal
  assert.match(((await it(true, false).installer.offer(bare, gone)) as { text: string }).text, /built without a package for Linux/)
  assert.equal(await it(false).installer.offer({ ...bare, old: true }, gone), null)
  assert.deepEqual(asked, [{ kind: 'install', host: 'box', old: true }])
  assert.deepEqual(told, [])
  const one = it(true)
  const wrong = (await one.installer.offer(bare, gone)) as { step: string }
  assert.equal(wrong.step, 'download')
  assert.deepEqual(told, [{ step: 'begin', host: 'box', old: false, kind: 'Linux', steps: ['download', 'copy', 'start', 'signin'] }, { step: 'download', state: 'busy' }])
  assert.deepEqual(one.end({ text: 'x' }).wrong, { text: 'x', step: 'download' }, 'whatever went wrong belongs to a step by now')
  assert.deepEqual(told.at(-1), { step: 'end', wrong: { text: 'x', step: 'download' }, stops: null })
})
