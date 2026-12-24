import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { keysIn, labelOf, parseForm, parseQuestion, parseSpec, readSaid, remoteCommand, saidWrong, sshArgs, sshWrong, typed, whoFrom, type SshSpec } from '../src/main/ssh.ts'

const form = (to: string, more: object = {}) => parseForm({ to, port: '', auth: 'auto', key: '', ...more })
const auto = (to: string): SshSpec => ({ to, auth: 'auto' })

test('the form is read, and what is wrong with it is said at its field', () => {
  assert.deepEqual(form(' ssh you@my-server '), auto('you@my-server'))
  assert.deepEqual(form('my-server:2222'), { to: 'my-server', port: 2222, auth: 'auto' })
  assert.deepEqual(form('you@fd00::1', { port: '22' }), { to: 'you@fd00::1', port: 22, auth: 'auto' })
  assert.deepEqual(form('dom\\you@host', { auth: 'pass', key: '/k' }), { to: 'dom\\you@host', auth: 'pass' })
  assert.deepEqual(form('box', { auth: 'key', key: '~/.ssh/my key' }), { to: 'box', auth: 'key', key: '~/.ssh/my key' })
  for (const [to, more, field] of [
    ['', {}, 'to'],
    ['-oProxyCommand=touch /tmp/x', {}, 'to'],
    ['you@-oProxyCommand=x', {}, 'to'],
    ['-x@host', {}, 'to'],
    ['host;reboot', {}, 'to'],
    ['$(id)@host', {}, 'to'],
    ['a b', {}, 'to'],
    ['ho\nst', {}, 'to'],
    ['box', { port: '0' }, 'port'],
    ['box', { port: '-1' }, 'port'],
    ['box', { port: '70000' }, 'port'],
    ['box', { auth: 'key' }, 'key'],
    ['box', { auth: 'key', key: 'relative' }, 'key'],
  ] as const) {
    const r = form(to, more)
    assert.ok('text' in r && r.field === field, `${to} ${JSON.stringify(more)}: ${JSON.stringify(r)}`)
  }
})

test('what the app kept is read as strictly', () => {
  assert.deepEqual(parseSpec({ to: 'you@box', port: 22, auth: 'key', key: '/k', password: 'x' }), { to: 'you@box', port: 22, auth: 'key', key: '/k' })
  for (const bad of [null, 'box', {}, { to: '-x', auth: 'auto' }, { to: 'box', auth: 'x' }, { to: 'box', auth: 'key' }, { to: 'box', port: '22', auth: 'auto' }]) assert.equal(parseSpec(bad), null)
})

test('the server is an argument of its own after --, and the tunnel is this computer’s only', () => {
  const args = sshArgs({ to: 'you@box', port: 2222, auth: 'key', key: '~/.ssh/a%b' }, { socket: '/tmp/x/t', remote: 7433, link: true })
  assert.deepEqual(args.slice(-3), ['--', 'you@box', remoteCommand(true)])
  assert.equal(args[args.indexOf('-L') + 1], '/tmp/x/t:127.0.0.1:7433')
  assert.equal(args[args.indexOf('-i') + 1], `${homedir()}/.ssh/a%%b`)
  assert.equal(args[args.indexOf('-p') + 1], '2222')
  assert.ok(args.includes('IdentitiesOnly=yes') && !args.includes('PubkeyAuthentication=no'))
  assert.ok(!sshArgs(auto('box'), { socket: '/t', remote: 2, link: false }).some((a) => /Identit|Authentications/.test(a)), 'the person’s own setup')
})

test('the server’s command holds one pair of quotes, and is a script a shell reads', () => {
  for (const link of [true, false]) {
    const c = remoteCommand(link)
    assert.match(c, /^sh -c '[^'\\!]*'$/)
    execFileSync('sh', ['-n', '-c', c.slice(7, -1)])
  }
  const out = execFileSync('sh', ['-c', remoteCommand(true)], { env: { HOME: '/nonexistent', PATH: '/nonexistent:/bin:/usr/bin' }, encoding: 'utf8' })
  if (!out.includes('"aloftTunnel"')) assert.deepEqual(readSaid(out), { error: 'missing' })
})

test('the server’s line is found among what its login prints', () => {
  const ID = 'a1'.repeat(16)
  assert.deepEqual(readSaid('{"aloftTunnel":1,"port":7433}\n'), { error: 'old' })
  assert.equal(readSaid('Welcome!\n{"aloftTunnel":1,"port":7433'), null, 'not whole yet')
  assert.deepEqual(readSaid('Welcome!\n{"x":1}\n{"aloftTunnel":1,"port":7434,"install":"' + ID + '","link":"http://localhost:7434/open#k"}\n'), { port: 7434, install: ID, link: 'http://localhost:7434/open#k' })
  assert.deepEqual(readSaid('{"aloftTunnel":1,"error":"notRunning","why":"x"}\n'), { error: 'notRunning' })
  assert.deepEqual(readSaid('aloftTunnel missing\n'), { error: 'missing' })
  assert.equal(readSaid('{"aloftTunnel":1,"port":"7433"}\n{"aloftTunnel":1,"port":99999}\n{aloftTunnel\n'), null)
  assert.match(saidWrong('missing', auto('you@box')).text, /^box has no agentloft/)
  assert.equal(saidWrong('notRunning', auto('box')).command, 'aloft service install')
})

test('why ssh ended is said in words, and what the person has to settle is not tried again', () => {
  const says = (stderr: string, spec = auto('you@box')) => sshWrong(stderr, spec)
  const denied = says('Permission denied, please try again.\nyou@box: Permission denied (publickey).\r\n', { to: 'you@box', port: 2222, auth: 'key', key: "/k's" })
  assert.ok(denied.asks)
  assert.equal(denied.text, 'box did not let you in: Permission denied (publickey). Check that this works in a terminal:')
  assert.equal(denied.command, `ssh -p 2222 -i '/k'\\''s' you@box`)
  assert.equal(typed(auto('box')), 'ssh box')
  const changed = says('@@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n@@@@\nHost key for [box]:2222 has changed and you have requested strict checking.\nHost key verification failed.\n')
  assert.ok(changed.asks)
  assert.equal(changed.command, "ssh-keygen -R '[box]:2222'")
  assert.equal(says('Host key for $(reboot) has changed').command, 'ssh-keygen -R box')
  for (const [stderr, re, asks] of [
    ['Host key verification failed.', /was not accepted/, true],
    ['ssh: Could not resolve hostname box: Name or service not known', /No computer named box/, undefined],
    ['ssh: connect to host box port 2200: Connection refused', /does not accept ssh on port 2200\./, undefined],
    ['ssh: connect to host box port 22: Connection timed out', /does not answer/, undefined],
    ['Timeout, server box not responding.', /does not answer/, undefined],
    ['bind [127.0.0.1]:5432: Address already in use\nCould not request local forwarding.', /^Your SSH config opens a port.*5432/, undefined],
    ['usage: aloft open [--print]\n   aloft more', /older than this app/, undefined],
    ['odd \u001b[31mthing\u0007', /^ssh could not connect: odd  \[31mthing$/, undefined],
    ['', /ended before it was ready/, undefined],
  ] as const) {
    const w = says(stderr)
    assert.match(w.text, re)
    assert.equal(w.asks, asks, stderr)
  }
})

test('ssh’s questions are told apart', () => {
  const unknown = "The authenticity of host '[127.0.0.1]:7522 ([127.0.0.1]:7522)' can't be established.\nED25519 key fingerprint is: SHA256:eXeZp3BzDqTCm78SxhV5gF1rn3Bzs7aZqI1S1FNtVII\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "
  assert.deepEqual(parseQuestion(unknown, ''), { kind: 'hostKey', host: '[127.0.0.1]:7522', fingerprint: 'SHA256:eXeZp3BzDqTCm78SxhV5gF1rn3Bzs7aZqI1S1FNtVII' })
  assert.deepEqual(parseQuestion(`Enter passphrase for key '${homedir()}/.ssh/id_ed25519': `, ''), { kind: 'passphrase', key: '~/.ssh/id_ed25519' })
  assert.deepEqual(parseQuestion("you@box's password: ", ''), { kind: 'password', who: 'you@box' })
  assert.deepEqual(parseQuestion('(you@box) Password: ', ''), { kind: 'password', who: 'you@box' })
  assert.deepEqual(parseQuestion('(you@box) Verification code: ', ''), { kind: 'text', text: '(you@box) Verification code:' })
  // What a server says itself never looks like a question of ssh's own.
  for (const theirs of ["(you@box) Enter passphrase for key '/home/you/.ssh/id':", "(you@box) me@jump's password:", '(you@box) Continue (yes/no)?']) assert.deepEqual(parseQuestion(theirs, ''), { kind: 'text', text: theirs })
  assert.deepEqual(parseQuestion('Accept updated hostkeys? (yes/no): ', ''), { kind: 'confirm', text: 'Accept updated hostkeys? (yes/no):' })
  assert.deepEqual(parseQuestion('Confirm user presence for key ED25519-SK', 'none'), { kind: 'notice', text: 'Confirm user presence for key ED25519-SK' })
  assert.deepEqual(parseQuestion('Allow use of key x?', 'confirm'), { kind: 'confirm', text: 'Allow use of key x?' })
})

test('a password is for the server as ssh reads its name', () => {
  assert.deepEqual(whoFrom('user you\nhostname real.example\nport 22\n', auto('Box')), ['you@real.example', 'you@box'])
  assert.deepEqual(whoFrom('', auto('box')), [])
  assert.deepEqual(whoFrom('user you\nhostname box\nproxyjump you@box:2222\n', auto('box')), [], 'a jump host may ask in the same words')
})

test('names and keys', () => {
  assert.equal(labelOf('you@My_Server.example.com'), 'my-server-example-com')
  assert.equal(labelOf('you@10.0.0.5'), '10-0-0-5')
  assert.equal(labelOf('::'), 'server')
  assert.deepEqual(keysIn(['config', 'work.pub', 'work', 'id_ed25519', 'id_ed25519.pub', 'known_hosts', 'lone.pub']), ['~/.ssh/id_ed25519', '~/.ssh/work'])
})
