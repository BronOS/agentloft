import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NAMES, childEnv, importCommand } from '../src/main/environment.ts'

test('the service gets the session names on the list, and only those', () => {
  const env = {
    PATH: '/usr/bin:/home/u/.local/bin',
    SSH_AUTH_SOCK: '/run/user/1000/ssh',
    WAYLAND_DISPLAY: 'wayland-1',
    AWS_SECRET_ACCESS_KEY: 'shh',
    AGENTLOFT_TOKEN: 'agent',
    DISPLAY: '',
    XDG_SESSION_TYPE: 'bad\nline',
  }
  const cmd = importCommand(env)
  assert.ok(cmd)
  assert.equal(cmd.program, '/usr/bin/systemctl')
  assert.deepEqual(cmd.args, ['--user', 'import-environment', 'PATH', 'WAYLAND_DISPLAY', 'SSH_AUTH_SOCK'])
  assert.equal(cmd.env.AGENTLOFT_TOKEN, undefined, 'the agent token is never passed on')
  assert.equal(importCommand({ AWS_SECRET_ACCESS_KEY: 'x' }), null)
})

test('the list is the session, never agentloft or a secret', () => {
  for (const n of NAMES) assert.ok(!n.startsWith('AGENTLOFT') && !/SECRET|TOKEN|KEY/.test(n), n)
  for (const n of ['PATH', 'SSH_AUTH_SOCK', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS']) {
    assert.ok((NAMES as readonly string[]).includes(n), n)
  }
})

test('no process main starts inherits an agent token', () => {
  const env = childEnv({ AGENTLOFT_TOKEN: 't', ELECTRON_RUN_AS_NODE: '1', HOME: '/h', AGENTLOFT_DATA_DIR: '/tmp/x' })
  assert.deepEqual(env, { HOME: '/h', AGENTLOFT_DATA_DIR: '/tmp/x' })
})
