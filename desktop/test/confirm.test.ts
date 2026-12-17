import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ask, buttons, clean, confirmWiden, widenWords } from '../src/main/confirm.ts'

const q = { message: 'm', detail: 'd', yes: 'Allow', no: 'Don’t Allow' }

test('the default and the cancel button are always no', () => {
  for (const mac of [true, false]) {
    const b = buttons(q, mac)
    assert.equal(b.buttons[b.no], 'Don’t Allow')
    assert.equal(b.buttons[b.yes], 'Allow')
  }
})

test('only the yes button allows; Esc, a closed dialog and a failure are no', async () => {
  const answering = (response: number | Error) => ({
    showMessageBox: async (...a: unknown[]) => {
      const o = a[a.length - 1] as { defaultId: number; cancelId: number }
      assert.equal(o.defaultId, o.cancelId)
      if (response instanceof Error) throw response
      return { response, checkboxChecked: false }
    },
  })
  for (const mac of [true, false]) {
    const b = buttons(q, mac)
    assert.equal(await ask(answering(b.yes) as never, null, q, mac), true)
    assert.equal(await ask(answering(b.no) as never, null, q, mac), false, 'Esc gives the cancel id')
    assert.equal(await ask(answering(new Error('crashed')) as never, null, q, mac), false)
    assert.equal(await ask(answering(7) as never, null, q, mac), false)
  }
  const never = { showMessageBox: () => Promise.reject(new Error('window closed')) }
  assert.equal(await confirmWiden(never as never, null, { kind: 'pair' }, null, false), false)
})

test('the dialog names the project main holds, cleaned', () => {
  assert.match(widenWords({ kind: 'invite', project: 'p1' }, 'harbor-api').message, /invite a guest to harbor-api\?/)
  assert.equal(clean('evil\u{202e}gnp.exe\nAllow'), 'evil gnp.exe Allow')
  assert.equal(clean('\u{200b}'), 'this project')
  assert.equal(clean('x'.repeat(100)).length, 64)
  assert.match(widenWords({ kind: 'pair' }, null).message, /pair a new device/)
})
