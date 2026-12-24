import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  binaries,
  checkRunFolder,
  coalesce,
  detachedCommand,
  logFile,
  parsePaths,
  serviceStatus,
  start,
  readWelcome,
  type Run,
} from '../src/main/daemon.ts'

test('a detached daemon keeps only its stdin, stdout and stderr of what it inherits', async () => {
  // Stands in for the daemon: lists its own descriptors (and the one the listing opens). A glob, not `ls`: macOS's
  // `ls` opens its working folder as well.
  const [program, argv] = detachedCommand('/bin/sh', ['-c', 'cd /dev/fd && echo *'], { scoped: false, shell: '/bin/sh' })
  // Three more open descriptors, as Electron's main process leaves them.
  const child = spawn(program, argv, { stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout!.on('data', (b: Buffer) => (out += b.toString()))
  await new Promise((r) => child.once('close', r))
  assert.deepEqual(out.trim().split(/\s+/).map(Number).toSorted((a, b) => a - b), [0, 1, 2, 3])
  // In a scope, systemd-run comes after the shell: it would expand the script's `$`.
  const [shell, rest] = detachedCommand('/d', ['--port', '0'], { scoped: true, shell: '/bin/bash' })
  assert.equal(shell, '/bin/bash')
  assert.deepEqual(rest.slice(2), ['agentloft-daemon', '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--', '/d', '--port', '0'])
})

test('status asks made while one is under way share it', async () => {
  let runs = 0
  let finish: (v: string) => void = () => {}
  const status = coalesce(() => (runs++, new Promise<string>((ok) => (finish = ok))))
  const a = status()
  const b = status()
  finish('on')
  assert.deepEqual(await Promise.all([a, b]), ['on', 'on'])
  assert.equal(runs, 1)
  const c = status()
  finish('off')
  assert.equal(await c, 'off')
  assert.equal(runs, 2, 'a later ask asks again')
})

test('--paths must name absolute paths and a port', () => {
  const good = '{"data":"/d","socket":"/d/run/aloft.sock","port":7433}'
  assert.deepEqual(parsePaths(good), { data: '/d', socket: '/d/run/aloft.sock', port: 7433 })
  const bad = ['', 'x', 'null', '{"data":"d","socket":"/s","port":1}', '{"data":"/d","socket":"/s","port":0}']
  for (const b of [...bad, '{"data":"/d","socket":"/s","port":"7433"}']) assert.equal(typeof parsePaths(b), 'string', b)
})

test('the port comes only from a welcome', () => {
  assert.equal(readWelcome('{"type":"welcome","port":7433}')?.port ?? null, 7433)
  assert.equal(readWelcome('{"type":"welcome"}')?.port ?? null, null)
  assert.equal(readWelcome('{"type":"event","port":7433}')?.port ?? null, null)
  assert.equal(readWelcome('{"type":"welcome","port":70000}')?.port ?? null, null)
  assert.equal(readWelcome('nope')?.port ?? null, null)
})

test('the socket folder must be ours, a real folder, at 0700', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    const run = join(dir, 'run')
    await mkdir(run, { mode: 0o700 })
    const sock = join(run, 'aloft.sock')
    const server = createServer().listen(sock)
    await new Promise((r) => server.once('listening', r))
    assert.equal(await checkRunFolder(sock), null)
    await chmod(run, 0o755)
    assert.match((await checkRunFolder(sock)) ?? '', /mode 755/)
    await chmod(run, 0o700)
    assert.match((await checkRunFolder(sock, (process.getuid?.() ?? 0) + 1)) ?? '', /another user/)
    await new Promise((r) => server.close(r))
    // A link in place of the folder is refused, even to a good one.
    const link = join(dir, 'linked')
    await symlink(run, link)
    assert.match((await checkRunFolder(join(link, 'aloft.sock'))) ?? '', /not a folder/)
    assert.notEqual(await checkRunFolder(join(dir, 'missing', 'aloft.sock')), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a packaged app ignores the variables', () => {
  const env = { AGENTLOFT_DAEMON: '/tmp/evil', AGENTLOFT_ALOFT: '/tmp/evil-aloft' }
  assert.deepEqual(binaries(env, '/opt/al', true), { daemon: '/opt/al/agentloft-daemon', aloft: '/opt/al/aloft' })
})

test('the data folder above the socket must be ours and 0700 too', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    const data = join(dir, 'd')
    const runDir = join(data, 'run')
    await mkdir(runDir, { recursive: true, mode: 0o700 })
    await chmod(data, 0o755)
    await chmod(runDir, 0o700)
    const sock = join(runDir, 'aloft.sock')
    const srv = createServer().listen(sock)
    try {
      await new Promise((r) => srv.once('listening', r))
      assert.match((await checkRunFolder(sock)) ?? '', /d is mode 755/)
      await chmod(data, 0o700)
      assert.equal(await checkRunFolder(sock), null)
    } finally {
      srv.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the binaries: the variables, else beside the app', () => {
  assert.deepEqual(binaries({}, '/opt/al', false), { daemon: '/opt/al/agentloft-daemon', aloft: '/opt/al/aloft' })
  assert.deepEqual(binaries({ AGENTLOFT_DAEMON: '/d', AGENTLOFT_ALOFT: '/a' }, '/opt/al', false), { daemon: '/d', aloft: '/a' })
})

test('a started daemon logs beside the service, never in the data folder', () => {
  assert.equal(logFile({ HOME: '/h' }, false), '/h/.local/state/agentloft/daemon.log')
  assert.equal(logFile({ HOME: '/h', XDG_STATE_HOME: '/s' }, false), '/s/agentloft/daemon.log')
  assert.equal(logFile({ HOME: '/h' }, true), '/h/Library/Logs/agentloft/daemon.log')
})

test('the service is installed after the import, by aloft, without the agent token', async () => {
  const calls: { program: string; args: string[]; env: Record<string, string> }[] = []
  const r: Run = async (program, args, env) => {
    calls.push({ program, args, env })
    return { code: 0, stdout: '', stderr: '' }
  }
  const env = { HOME: '/h', PATH: '/usr/bin', AGENTLOFT_TOKEN: 'x' }
  const linux = { env, mac: false, daemon: '/d', aloft: '/a', socket: '/nowhere/run/aloft.sock', run: r, tries: 1, everyMs: 0 }
  const out = await start('service', linux)
  assert.ok('failed' in out, 'nothing answers on that socket')
  assert.deepEqual(
    calls.map((c) => [c.program, ...c.args]),
    [
      ['/usr/bin/systemctl', '--user', 'import-environment', 'PATH'],
      ['/a', 'service', 'install'],
    ],
  )
  assert.ok(calls.every((c) => c.env.AGENTLOFT_TOKEN === undefined))

  calls.length = 0
  const mac = { env: { HOME: '/h', AGENTLOFT_DAEMON: '/d' }, mac: true, daemon: '/d', aloft: '/a', socket: '/n/s', run: r, tries: 0 }
  await start('service', mac)
  assert.deepEqual(
    calls.map((c) => [c.program, ...c.args]),
    [['/a', 'service', 'install', '--daemon', '/d']],
    'no import on macOS',
  )
})

test('service status is read strictly', async () => {
  const says =
    (stdout: string, code = 0): Run =>
    async () => ({ code, stdout, stderr: '' })
  assert.deepEqual(await serviceStatus('/a', {}, says('{"file":"ours","running":true}\n')), { file: 'ours', running: true })
  assert.equal(await serviceStatus('/a', {}, says('{"file":"x","running":true}')), null)
  assert.equal(await serviceStatus('/a', {}, says('', 1)), null)
})
