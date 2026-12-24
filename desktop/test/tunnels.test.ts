// The tunnels against a stand-in `ssh`: a script that asks through SSH_ASKPASS as the real one does, prints the server's
// line and stays until its input closes. What it does is in files of the test's folder. The real `ssh` and `sshd` are
// in e2e/ssh.spec.ts.

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Question, SshSpec } from '../src/main/ssh.ts'
import { isFree, pickPort, tunnels, type Ask } from '../src/main/tunnels.ts'

const SSH = `#!/bin/sh
cd "$DIR"
case " $* " in *" -G "*) printf 'user you\\nhostname box.example\\n'; exit 0;; esac
echo "$$" >> runs
echo "$*" >> args
[ -f fail ] && { cat fail >&2; exit 255; }
if [ -f prompts ]; then
  while read -r p; do
    a=$("$SSH_ASKPASS" "$p" </dev/null) || { echo 'you@box: Permission denied (password).' >&2; exit 255; }
    echo "$p=$a" >> answers
  done < prompts
fi
cat said
exec cat > /dev/null
`
// The app's `aloft` as an askpass program (its own tests are in Rust), in node.
const ASKPASS = `#!${process.execPath}
const s = require('node:net').connect(process.env.AGENTLOFT_ASKPASS, () => s.write(JSON.stringify({ prompt: process.argv[2], kind: process.env.SSH_ASKPASS_PROMPT ?? '' }) + '\\n'))
let t = ''
s.on('data', (b) => (t += b)).on('error', () => process.exit(1)).on('close', () => {
  const a = t && JSON.parse(t).answer
  if (typeof a !== 'string') process.exit(1)
  process.stdout.write(a + '\\n')
})
`
const ID = 'a1'.repeat(16)
const SAID = `{"aloftTunnel":1,"port":7433,"install":"${ID}","link":"http://localhost:7433/open#k"}\n`
const UP = { port: 7433, install: ID, link: 'http://localhost:7433/open#k' }
const box: SshSpec = { to: 'you@box', auth: 'auto' }
const nobody: Ask = async () => assert.fail('nobody is asked')

async function rig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'al-tun-'))
  const put = (name: string, text: string | null, mode = 0o600) => (text === null ? rmSync(join(dir, name), { force: true }) : writeFileSync(join(dir, name), text, { mode }))
  put('ssh', SSH, 0o700)
  put('askpass', ASKPASS, 0o700)
  put('said', SAID)
  const lines = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trimEnd().split('\n') : [])
  const changes: string[] = []
  const origin = `http://box.localhost:${await pickPort(new Set())}`
  const tun = tunnels({
    ssh: join(dir, 'ssh'),
    aloft: join(dir, 'askpass'),
    env: { PATH: process.env.PATH!, DIR: dir },
    changed: (o) => changes.push(tun.state(o)?.kind ?? 'none'),
    retryMs: [20, 60],
    answerMs: 1500,
  })
  t.after(async () => {
    await tun.stop(origin)
    rmSync(dir, { recursive: true, force: true })
  })
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 500; i++) {
      if (ok()) return
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.fail(`${what}: ${JSON.stringify(tun.state(origin))} ${changes}`)
  }
  return { tun, origin, put, lines, changes, until }
}

test('a connection is up until it is stopped, and its program goes with it', async (t) => {
  const r = await rig(t)
  assert.deepEqual(await r.tun.connect(r.origin, box, { link: true, ask: nobody }), UP)
  assert.ok(r.tun.isUp(r.origin))
  const pid = Number(r.lines('runs')[0])
  process.kill(pid, 0)
  await r.tun.stop(r.origin)
  assert.throws(() => process.kill(pid, 0))
  assert.equal(r.tun.state(r.origin), null)
})

test('a password from the form goes to its own server only, once', async (t) => {
  const r = await rig(t)
  r.put('prompts', "me@jump's password:\nyou@box.example's password:\nyou@box.example's password:\n")
  const asked: [Question, boolean][] = []
  const got = await r.tun.connect(r.origin, { to: 'you@box', auth: 'pass' }, {
    link: true,
    password: 'typed',
    ask: async (q, again) => {
      asked.push([q, again])
      return `answer ${asked.length}`
    },
  })
  assert.ok(!('text' in got))
  assert.deepEqual(asked, [[{ kind: 'password', who: 'me@jump' }, false], [{ kind: 'password', who: 'you@box.example' }, true]])
  assert.deepEqual(r.lines('answers').map((l) => l.split('=')[1]), ['answer 1', 'typed', 'answer 2'])
  assert.ok(!r.lines('args').join().includes('typed'), 'never an argument')
})

test('another port there: the tunnel is made again to it, and nobody is asked twice', async (t) => {
  const r = await rig(t)
  r.put('prompts', 'Enter passphrase for key /k:\n')
  r.put('said', SAID.replace('"port":7433', '"port":7500'))
  let asked = 0
  await r.tun.connect(r.origin, box, { link: false, ask: async () => String(++asked) })
  assert.equal(asked, 1)
  assert.deepEqual(r.lines('args').map((a) => /127\.0\.0\.1:(\d+)/.exec(a)![1]), ['7433', '7500'])
  assert.ok(r.tun.isUp(r.origin))
})

test('a dropped connection comes back by itself; one that has to ask waits for the person', async (t) => {
  const r = await rig(t)
  await r.tun.connect(r.origin, box, { link: false, ask: nobody })
  process.kill(Number(r.lines('runs')[0]))
  await r.until('up again', () => r.lines('runs').length === 2 && r.tun.isUp(r.origin))
  assert.deepEqual(r.changes, ['up', 'connecting', 'up'])

  r.put('fail', 'ssh: connect to host box port 22: Connection timed out\n')
  process.kill(Number(r.lines('runs')[1]))
  await r.until('trying', () => r.lines('runs').length > 4)
  assert.deepEqual(r.tun.state(r.origin), { kind: 'lost', why: 'box does not answer.', was: true })
  r.put('prompts', 'Enter passphrase for key /k:\n')
  r.put('fail', null)
  await r.until('waits', () => r.tun.state(r.origin)?.kind === 'asks')
  const runs = r.lines('runs').length
  await new Promise((ok) => setTimeout(ok, 200))
  assert.equal(r.lines('runs').length, runs, 'no more tries')
  assert.deepEqual(r.lines('answers'), [])

  assert.deepEqual(await r.tun.connect(r.origin, box, { link: false, ask: async () => 'x' }), UP)
  assert.ok(r.tun.isUp(r.origin))
})

test('refused is not tried again, and a password is not even tried', async (t) => {
  const r = await rig(t)
  r.put('fail', 'you@box: Permission denied (publickey).\n')
  r.tun.start(r.origin, box)
  await r.until('refused', () => r.tun.state(r.origin)?.kind === 'asks')
  assert.deepEqual(r.tun.state(r.origin), { kind: 'asks', why: 'box did not let you in: Permission denied (publickey).', was: false })
  await r.tun.stop(r.origin)
  const runs = r.lines('runs').length
  r.tun.start(r.origin, { to: 'you@box', auth: 'pass' })
  await r.until('asks', () => r.tun.state(r.origin)?.kind === 'asks')
  assert.equal(r.lines('runs').length, runs)
})

test('no answer and Cancel end the try', async (t) => {
  const r = await rig(t)
  r.put('prompts', 'Enter passphrase for key /k:\n')
  const cancel = new AbortController()
  assert.deepEqual(await r.tun.connect(r.origin, box, { link: false, ask: async () => null }), { text: '', cancelled: true })
  let gone = false
  const trying = r.tun.connect(r.origin, box, {
    link: false,
    signal: cancel.signal,
    ask: (_q, _again, left) => {
      setTimeout(() => cancel.abort(), 20)
      return new Promise((done) => left.addEventListener('abort', () => ((gone = true), done(null))))
    },
  })
  assert.deepEqual(await trying, { text: '', cancelled: true })
  assert.ok(gone, 'the question is taken away')
})

test('a port that another program has is never used', async (t) => {
  const r = await rig(t)
  const port = Number(new URL(r.origin).port)
  for (const host of ['127.0.0.1', '::1']) {
    const other = createServer()
    const has = await new Promise<boolean>((ok) => other.once('error', () => ok(false)).listen({ port, host }, () => ok(true)))
    if (!has) continue
    assert.equal(await isFree(port), false, host)
    const got = await r.tun.connect(r.origin, box, { link: false, ask: nobody })
    assert.match('text' in got ? got.text : '', /^Another program on this computer uses port/)
    await new Promise((ok) => other.close(ok))
  }
  assert.deepEqual(r.lines('runs'), [])
})

test('the port here is the app’s while it has the server, and leads there only while the tunnel is up', async (t) => {
  const r = await rig(t)
  const port = Number(new URL(r.origin).port)
  const visit = () =>
    new Promise<string>((done) => {
      let text = ''
      const s = connect(port, '127.0.0.1', () => s.write('hi'))
      s.on('data', (b) => (text += b)).on('error', () => {}).on('close', () => done(text))
    })
  await r.tun.connect(r.origin, box, { link: false, ask: nobody })
  // What `ssh` would listen on.
  const socket = / -L (\S+):127\.0\.0\.1:7433 /.exec(` ${r.lines('args')[0]} `)![1]!
  const far = createServer((s) => void s.on('error', () => {}).on('data', (b) => s.end(`far ${b}`)))
  await new Promise<void>((ok) => far.listen(socket, ok))
  t.after(() => far.close())
  assert.equal(await visit(), 'far hi')

  r.put('fail', 'ssh: connect to host box port 22: Connection timed out\n')
  process.kill(Number(r.lines('runs')[0]))
  await r.until('lost', () => r.tun.state(r.origin)?.kind === 'lost')
  assert.equal(await isFree(port), false, 'no other program can take it')
  assert.equal(await visit(), '', 'nobody is let in')
  await r.tun.stop(r.origin)
  assert.equal(await isFree(port), true)
})

test('a name that leads to another installation gets nothing of the first one’s', async (t) => {
  const r = await rig(t)
  await r.tun.connect(r.origin, box, { link: false, ask: nobody, install: ID })
  r.put('said', SAID.replace(ID, 'b2'.repeat(16)))
  process.kill(Number(r.lines('runs')[0]))
  await r.until('waits', () => r.tun.state(r.origin)?.kind === 'asks')
  assert.ok(!r.changes.slice(1).includes('up'))
  const got = await r.tun.connect(r.origin, box, { link: true, ask: nobody, install: ID })
  assert.match('text' in got ? got.text : '', /leads to another agentloft/)
  assert.ok(!r.tun.isUp(r.origin))
})

test('Cancel between the two runs ends both, and a server silent after an answer is given up', async (t) => {
  const r = await rig(t)
  r.put('said', SAID.replace('"port":7433', '"port":7500'))
  const cancel = new AbortController()
  const trying = r.tun.connect(r.origin, box, { link: false, ask: nobody, signal: cancel.signal })
  // The first run is there; its answer, and so the second, is some milliseconds away.
  while (r.lines('runs')[0] === undefined) await new Promise((ok) => setImmediate(ok))
  cancel.abort()
  assert.deepEqual(await trying, { text: '', cancelled: true })
  for (const pid of r.lines('runs')) assert.throws(() => process.kill(Number(pid), 0))

  r.put('said', '')
  r.put('prompts', 'Enter passphrase for key /k:\n')
  const got = await r.tun.connect(r.origin, box, { link: false, ask: async () => 'x' })
  assert.equal('text' in got && got.text, 'box does not answer.')
})

test('a one-time code is asked for again by the second run, a password is not', async (t) => {
  const r = await rig(t)
  r.put('said', SAID.replace('"port":7433', '"port":7500'))
  r.put('prompts', '(you@box) Password:\n(you@box) Verification code:\n')
  const asked: string[] = []
  await r.tun.connect(r.origin, box, { link: false, ask: async (q) => (asked.push(q.kind), String(asked.length)) })
  assert.deepEqual(asked, ['password', 'text', 'text'])
  assert.ok(r.tun.isUp(r.origin))
})

test('a daemon that moved to another port is found again, by the person when ssh would ask', async (t) => {
  const r = await rig(t)
  r.put('prompts', "The authenticity of host 'box (10.0.0.1)' can't be established. SHA256:x (yes/no)?\n")
  await r.tun.connect(r.origin, box, { link: false, ask: async () => 'yes' })
  r.put('prompts', null)
  r.put('said', SAID.replace('"port":7433', '"port":7500'))
  r.tun.renew(r.origin)
  await r.until('up at the new port', () => r.lines('runs').length === 3 && r.tun.isUp(r.origin))
  assert.match(r.lines('args').at(-1)!, /127\.0\.0\.1:7500/)

  r.put('prompts', 'Enter passphrase for key /k:\n')
  await r.tun.connect(r.origin, box, { link: false, ask: async () => 'x' })
  r.tun.renew(r.origin)
  await r.until('waits', () => r.tun.state(r.origin)?.kind === 'asks')
})
