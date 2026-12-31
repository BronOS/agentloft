import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ask, buttons, clean, confirmWiden, readForDialog, widenWords } from '../src/main/confirm.ts'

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
  assert.match(widenWords({ kind: 'pair' }, null)!.message, /Allow a new client to connect/)
})

test('the dialog says what the approval allows: which tabs, and for how long', () => {
  const all = widenWords(invite('all', [], 'hour'), harbor)!.detail
  assert.match(all, /every tab of harbor-api, including ones you open later/)
  assert.match(all, /works once, within an hour/)
  const two = widenWords(invite('only', [5, 3], 'week'), harbor)!.detail
  assert.match(two, /2 tabs of harbor-api:\n• server #3\n• tests #5\n/)
  assert.match(two, /within a week/)
  assert.match(widenWords(invite('only', [3], 'day'), harbor)!.detail, /1 tab of harbor-api:\n• server #3\n.*within a day/s)
  // A title is the page's: cleaned like a name.
  assert.match(widenWords(invite('only', [8], 'day'), harbor)!.detail, /evil gnp Allow/)
  const many = { name: 'm', tabs: [1, 2, 3, 4, 5, 6, 7].map((t) => ({ terminal: t, title: `t${t}` })) }
  // Every tab the approval covers is named, one per line: none hides behind "and 2 more".
  assert.match(widenWords(invite('only', [1, 2, 3, 4, 5, 6, 7], 'day'), many)!.detail, /7 tabs of m:\n• t1 #1\n• t2 #2\n• t3 #3\n• t4 #4\n• t5 #5\n• t6 #6\n• t7 #7\n/)
})

test('more tabs than a dialog can list are not asked about; every tab is named with its number', () => {
  const nine = { name: 'm', tabs: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((t) => ({ terminal: t, title: `t${t}` })) }
  assert.match(widenWords(invite('only', [1, 2, 3, 4, 5, 6, 7, 8], 'day'), nine)!.detail, /8 tabs of m:/)
  assert.equal(widenWords(invite('only', [1, 2, 3, 4, 5, 6, 7, 8, 9], 'day'), nine), null)
  const twins = { name: 'm', tabs: [{ terminal: 3, title: 'zsh' }, { terminal: 5, title: 'zsh' }, { terminal: 6, title: 'vim' }] }
  assert.match(widenWords(invite('only', [3, 5, 6], 'hour'), twins)!.detail, /• zsh #3\n• zsh #5\n• vim #6\n/)
  // One of the two: still its number, so a program titled "zsh #5" cannot pass for the other.
  assert.match(widenWords(invite('only', [3], 'hour'), twins)!.detail, /1 tab of m:\n• zsh #3\n/)
})

test('a tab main does not know of in the project is not asked about', () => {
  assert.equal(widenWords(invite('only', [3, 9], 'hour'), harbor), null)
  assert.equal(widenWords(invite('all', [], 'hour'), null), null, 'an unknown project')
})

const HASH = 'a'.repeat(64)
const staged = (o: Record<string, unknown> = {}) =>
  ({
    stage: 's1',
    plugin: { id: 'dev.example.reviewer', name: 'Reviewer', version: '1.2.0' },
    source: { kind: 'git', url: 'https://github.com/example/reviewer', tag: 'v1.2.0', commit: 'c'.repeat(40) },
    manifestHash: HASH,
    permissions: [
      { key: 'terminals.read', tone: 'read', text: ['Read what your terminals show'] },
      { key: 'run', tone: 'run', text: ['Run ', { code: 'gh' }, ' as you'], new: true },
    ],
    downgrade: false,
    ...o,
  }) as never

test('Install: worded from the stage main read itself, bound to its manifest', () => {
  const what = { kind: 'install', stage: 's1', manifestHash: HASH } as const
  const w = widenWords(what, null, { staged: staged() })!
  assert.equal(w.message, 'Allow agentloft to install Reviewer 1.2.0?')
  assert.match(w.detail, /^From https:\/\/github\.com\/example\/reviewer at v1\.2\.0\.\nIt may:\n• Read what your terminals show\n• Run “gh” as you \(new\)\n/)
  assert.equal(widenWords({ ...what, manifestHash: 'b'.repeat(64) }, null, { staged: staged() }), null, 'another manifest')
  assert.equal(widenWords({ ...what, stage: 's2' }, null, { staged: staged() }), null, 'another stage')
  assert.equal(widenWords(what, null, null), null, 'nothing read: nothing asked')
  assert.equal(widenWords(what, null, {}), null)
  assert.match(widenWords(what, null, { staged: staged({ installed: { version: '1.1.0' } }) })!.message, /update Reviewer to 1\.2\.0\?/)
  assert.match(widenWords(what, null, { staged: staged({ installed: { version: '2.0.0' }, downgrade: true }) })!.message, /go back to Reviewer 1\.2\.0\?/)
  assert.match(widenWords(what, null, { staged: staged({ source: { kind: 'linked', path: '/home/me/reviewer' } }) })!.detail, /^From the folder \/home\/me\/reviewer\./)
  assert.match(widenWords(what, null, { staged: staged({ permissions: [] }) })!.detail, /asks for no permissions/)
  const many = Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, tone: 'other', text: [`thing ${i}`] }))
  const d = widenWords(what, null, { staged: staged({ permissions: many }) })!.detail
  assert.equal(d.match(/^• /gm)?.length, 12)
  assert.match(d, /…and 3 more, listed in agentloft’s window\./)
  // The daemon's warning beside a permission is part of it.
  const local = staged({ permissions: [{ key: 'net', tone: 'net', text: ['Reach the server you choose in its settings'], more: 'It may be on your own computer or local network.', new: true }] })
  assert.match(widenWords(what, null, { staged: local })!.detail, /• Reach the server you choose in its settings \(new\)\n {3}It may be on your own computer or local network\.\nAllow it/)
  // A plugin names itself: its name is one clean line.
  const evil = staged({ plugin: { id: 'x.y', name: 'Nice\u{202e}\nAllow', version: '1' } })
  assert.equal(widenWords(what, null, { staged: evil })!.message, 'Allow agentloft to install Nice Allow 1?')
})

test('Install: data kept from another source and the project it turns on in, as the approval says', () => {
  const what = { kind: 'install', stage: 's1', manifestHash: HASH } as const
  const old = staged({ oldData: { source: { kind: 'git', url: 'https://github.com/good/mail', tag: 'v1', commit: 'c'.repeat(40) } } })
  // The stage keeps another source's data: the approval must say what the page chose, and the dialog says it.
  assert.equal(widenWords(what, null, { staged: old }), null, 'old data, no choice: nothing asked')
  const keep = widenWords({ ...what, oldData: 'keep' }, null, { staged: old })!.detail
  assert.match(keep, /It keeps the data and sign-ins Reviewer left when installed from https:\/\/github\.com\/good\/mail at v1: this code can read them\./)
  const del = widenWords({ ...what, oldData: 'delete' }, null, { staged: old })!.detail
  assert.match(del, /It deletes the data Reviewer left when installed from https:\/\/github\.com\/good\/mail at v1\./)
  assert.equal(widenWords({ ...what, oldData: 'keep' }, null, { staged: staged() }), null, 'a choice about data there is not')
  // The project it turns on in, by the name main read.
  assert.match(widenWords({ ...what, enableIn: 'p1' }, null, { staged: staged(), project: 'harbor-api' })!.detail, /\nIt is turned on in harbor-api\./)
  assert.equal(widenWords({ ...what, enableIn: 'p1' }, null, { staged: staged() }), null, 'an unknown project')
})

test('Install: the files it takes over, in the daemon’s words, or that it takes none', () => {
  const what = { kind: 'install', stage: 's1', manifestHash: HASH } as const
  const takes = staged({ takes: ['Opens .sh files, instead of nvim', 'Opens .x\nfiles'] })
  assert.match(widenWords(what, null, { staged: takes })!.detail, /\nFrom now on it:\n• Opens \.sh files, instead of nvim\n• Opens \.x files\nAllow it/)
  const no = widenWords({ ...what, openTypes: false }, null, { staged: takes })!.detail
  assert.match(no, /\nFiles open as before: it is only offered under “Open with…”\.\n/)
  assert.doesNotMatch(no, /nvim/)
  assert.doesNotMatch(widenWords(what, null, { staged: staged() })!.detail, /From now on|Open with/)
  assert.equal(widenWords({ ...what, openTypes: false }, null, { staged: staged() }), null, 'a no to nothing')
  const many = widenWords(what, null, { staged: staged({ takes: Array.from({ length: 14 }, (_, i) => `Opens .t${i} files`) }) })!.detail
  assert.match(many, /…and 2 more, listed in agentloft’s window\./)
  // The end of a line says from whom: a long one is shown whole, or counted, never cut.
  const long = `Opens ${'.x'.repeat(150)} files, instead of Editor, your choice`
  const whole = widenWords(what, null, { staged: staged({ takes: [long, `Opens ${'y'.repeat(500)} files, instead of nvim`] }) })!.detail
  assert.ok(whole.includes(`• ${long}\n…and 1 more, listed in agentloft’s window.\n`), whole)
})

test('SettingsGrant: the daemon’s own words for what the setting allows', () => {
  const what = { kind: 'settingsGrant', plugin: 'dev.example.reviewer', key: 'lsp', value: 'gopls' } as const
  const permission = { key: 'run', tone: 'run', text: ['Run ', { code: 'gopls' }, ' as you, outside the sandbox'] } as never
  const w = widenWords(what, null, { name: 'Reviewer', permission })!
  assert.equal(w.message, 'Allow Reviewer more access?')
  assert.match(w.detail, /in every project it is on:\n• Run “gopls” as you, outside the sandbox\n/)
  assert.match(widenWords({ ...what, project: 'p1' }, null, { name: 'Reviewer', project: 'harbor-api', permission })!.detail, /in harbor-api:/)
  // An address is shown to its end, with the daemon's warning, or nothing is asked.
  const to = (host: string) => ({ key: 'net', tone: 'net', text: ['Send what it works with to ', { code: `http://${host}:8080` }], more: 'Others could read it.' }) as never
  const long = `${'a'.repeat(200)}.example.org`
  assert.ok(widenWords(what, null, { name: 'Reviewer', permission: to(long) })!.detail.includes(`${long}:8080”\nOthers could read it.\n`))
  assert.equal(widenWords(what, null, { name: 'Reviewer', permission: to('a'.repeat(2000)) }), null)
  assert.equal(widenWords({ ...what, project: 'p1' }, null, { name: 'Reviewer', permission }), null, 'an unknown project')
  assert.equal(widenWords(what, null, { name: 'Reviewer' }), null, 'no preview read')
  assert.equal(widenWords(what, null, { permission }), null, 'an unknown plugin')
})

test('Visibility: which plugin, which project', () => {
  const what = { kind: 'visibility', plugin: 'dev.example.reviewer', project: 'p1' } as const
  const w = widenWords(what, null, { name: 'Reviewer', project: 'harbor-api' })!
  assert.equal(w.message, 'Allow guests of harbor-api to see Reviewer?')
  assert.match(w.detail, /views as tabs, read only/)
  assert.equal(widenWords(what, null, { name: 'Reviewer' }), null, 'an unknown project')
  assert.equal(widenWords(what, null, { project: 'harbor-api' }), null, 'an unknown plugin')
})

test('what main cannot read for its dialog is a failure the window shows, never a quiet no', async () => {
  assert.deepEqual(await readForDialog('the plugin', async () => ({ name: 'Reviewer' })), { name: 'Reviewer' })
  await assert.rejects(readForDialog('what this plugin asks for', async () => Promise.reject(new Error('refused: no such stage'))), {
    message: 'agentloft could not read what this plugin asks for: refused: no such stage',
  })
  await assert.rejects(readForDialog('the plugin', async () => null), { message: 'agentloft could not read the plugin' })
  await assert.rejects(readForDialog('the project', () => null), { message: 'agentloft could not read the project' })
})

test('the network dialog lists what changes, from what main read, and asks nothing when nothing does', () => {
  const now = { listen: '127.0.0.1', port: 7433, allow: '', publicUrl: '' }
  const words = (settings: typeof now) => widenWords({ kind: 'network', was: now, settings }, null, null, now)
  const w = words({ ...now, listen: '0.0.0.0', publicUrl: 'https://example.com' })!
  assert.equal(w.message, 'Change the daemon’s network settings?')
  assert.match(w.detail, /^Listen address: 127\.0\.0\.1 → 0\.0\.0\.0\nPublic URL: none → https:\/\/example\.com\n/)
  assert.doesNotMatch(w.detail, /Port|Allowed IPs/)
  assert.equal(words(now), null)
  // A value too long to be read whole is not asked about; nor anything main could not read.
  assert.equal(words({ ...now, allow: '10.0.0.0/8,'.repeat(40) }), null)
  assert.equal(widenWords({ kind: 'network', was: now, settings: { ...now, port: 1 } }, null), null)
  const stale = { ...now, allow: '10.0.0.0/8' }
  assert.equal(widenWords({ kind: 'network', was: stale, settings: { ...now, port: 1 } }, null, null, now), null, 'they changed since the page read them')
})

test('a folder is asked about for showing and for changing in different words', () => {
  const folder = (change: boolean) => widenWords({ kind: 'folder', project: 'p1', folder: '/srv/notes', change }, harbor)!
  assert.match(folder(false).message, /show files from “\/srv\/notes” in harbor-api\?/)
  assert.match(folder(false).detail, /change none.*“Show this folder”/s)
  assert.match(folder(true).message, /change files in “\/srv\/notes”\?/)
  assert.match(folder(true).detail, /saved there.*harbor-api.*“Allow changes”/s)
  assert.equal(widenWords({ kind: 'folder', project: 'p9', folder: '/srv', change: true }, null), null, 'a project main does not know')
})
