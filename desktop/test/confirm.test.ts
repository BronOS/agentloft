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

const harbor = {
  name: 'harbor-api',
  tabs: [
    { terminal: 3, title: 'server' },
    { terminal: 5, title: 'tests' },
    { terminal: 8, title: 'evil\u{202e}gnp\nAllow' },
  ],
}
const invite = (scope: 'all' | 'only', tabs: number[], expires: 'hour' | 'day' | 'week') =>
  ({ kind: 'invite', project: 'p1', scope, tabs, expires }) as const

test('the dialog names the project main holds, cleaned', () => {
  assert.match(widenWords(invite('all', [], 'hour'), harbor)!.message, /invite a guest to harbor-api\?/)
  assert.equal(clean('evil\u{202e}gnp.exe\nAllow'), 'evil gnp.exe Allow')
  assert.equal(clean('\u{200b}'), 'this project')
  assert.equal(clean('x'.repeat(100)).length, 64)
  assert.match(widenWords({ kind: 'pair' }, null)!.message, /pair a new device/)
})

test('the dialog says what the approval allows: which tabs, and for how long', () => {
  const all = widenWords(invite('all', [], 'hour'), harbor)!.detail
  assert.match(all, /every tab of harbor-api, including ones you open later/)
  assert.match(all, /works once, within an hour/)
  const two = widenWords(invite('only', [5, 3], 'week'), harbor)!.detail
  assert.match(two, /2 tabs of harbor-api: server, tests\./)
  assert.match(two, /within a week/)
  assert.match(widenWords(invite('only', [3], 'day'), harbor)!.detail, /1 tab of harbor-api: server\..*within a day/s)
  // A title is the page's: cleaned like a name.
  assert.match(widenWords(invite('only', [8], 'day'), harbor)!.detail, /evil gnp Allow/)
  const many = { name: 'm', tabs: [1, 2, 3, 4, 5, 6, 7].map((t) => ({ terminal: t, title: `t${t}` })) }
  assert.match(widenWords(invite('only', [1, 2, 3, 4, 5, 6, 7], 'day'), many)!.detail, /7 tabs of m: t1, t2, t3, t4, t5 and 2 more\./)
})

test('a tab main does not know of in the project is not asked about', () => {
  assert.equal(widenWords(invite('only', [3, 9], 'hour'), harbor), null)
  assert.equal(widenWords(invite('all', [], 'hour'), null), null, 'an unknown project')
})
