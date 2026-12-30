import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openInSystem, reveal, type SystemShell } from '../src/main/shell.ts'

/** Files in a folder of their own, and a stand-in for the system: nothing is ever opened. */
function world(t: TestContext, answer = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'al-shell-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const did: string[] = []
  const shell: SystemShell = {
    openPath: async (path) => {
      did.push(`open ${path}`)
      return answer
    },
    showItemInFolder: (path) => void did.push(`reveal ${path}`),
  }
  const file = (name: string, bytes: string | Buffer = 'x', mode = 0o644) => {
    const path = join(dir, name)
    writeFileSync(path, bytes)
    chmodSync(path, mode)
    return path
  }
  return { dir, did, shell, file }
}
const at = (path: string, ownApp = false) => ({ path, ownApp })

test('a file that is only shown opens, whatever its name', async (t) => {
  const w = world(t)
  for (const name of ['a.pdf', 'a b.png', `it's "q".txt`, '-rf', 'README', 'notes.command.txt', '$(x).md', 'data.json', '.gitignore']) {
    const path = w.file(name)
    await openInSystem(w.shell, at(path), true)
    assert.equal(w.did.at(-1), `open ${path}`)
  }
  const empty = w.file('empty.txt', '')
  await openInSystem(w.shell, at(empty), false)
  assert.equal(w.did.at(-1), `open ${empty}`)
})

test('what would run instead of being shown is only revealed', async (t) => {
  const w = world(t)
  const scripts = ['a.command', 'B.COMMAND', 'a.tool', 'a.terminal', 'a.app', 'a.workflow', 'a.scpt', 'a.applescript', 'a.sh', 'a.py', 'a.jar', 'a.desktop', 'a.AppImage', 'a.run', 'a.exe', '.command']
  const installs = ['a.dmg', 'a.iso', 'a.pkg', 'a.mpkg', 'a.xip', 'a.deb', 'a.rpm', 'a.flatpakref', 'a.mobileconfig', 'a.webloc', 'a.inetloc', 'a.fileloc', 'a.url', 'a.lnk']
  const paths = [...scripts, ...installs].map((name) => w.file(name))
  // By what they are, under a harmless name.
  paths.push(w.file('run', 'x', 0o755), w.file('group.txt', 'x', 0o654), w.file('script.txt', '#!/bin/sh\necho'))
  for (const [i, hex] of ['7f454c46', 'cffaedfe', 'cafebabe', '4d5a'].entries()) paths.push(w.file(`program${i}.png`, Buffer.from(`${hex}00000000`, 'hex')))
  paths.push(w.file('alias.pdf', Buffer.from('book\0\0\0\0mark\0\0\0\0rest', 'latin1')))
  for (const path of paths) {
    await assert.rejects(openInSystem(w.shell, at(path), true), /could run something .* Reveal in Finder is there/, path)
    await assert.rejects(openInSystem(w.shell, at(path), false), /Show in file manager is there/, path)
  }
  assert.deepEqual(w.did, [])
  await reveal(w.shell, at(paths[0]!))
  assert.deepEqual(w.did, [`reveal ${paths[0]}`])
})

test('a file that asks for an app of its own is not opened with it', async (t) => {
  const w = world(t)
  const path = w.file('notes.txt')
  await assert.rejects(openInSystem(w.shell, at(path, true), true), /names an app of its own/)
  assert.deepEqual(w.did, [])
})

test('an old alias, or a file with a second fork, is not opened', { skip: process.platform !== 'darwin' }, async (t) => {
  const w = world(t)
  const path = w.file('old.pdf', '')
  writeFileSync(`${path}/..namedfork/rsrc`, 'usro')
  await assert.rejects(openInSystem(w.shell, at(path), true), /could run something/)
  assert.deepEqual(w.did, [])
})

test('nothing but a plain file by its own name: no link, folder, app bundle or pipe, and nothing that is gone', async (t) => {
  const w = world(t)
  const file = w.file('a.txt')
  mkdirSync(join(w.dir, 'Some.app'))
  mkdirSync(join(w.dir, 'real'))
  writeFileSync(join(w.dir, 'real/b.txt'), 'x')
  symlinkSync(file, join(w.dir, 'link.txt'))
  symlinkSync(join(w.dir, 'Some.app'), join(w.dir, 'app.txt'))
  symlinkSync(join(w.dir, 'real'), join(w.dir, 'way'))
  execFileSync('mkfifo', [join(w.dir, 'pipe.txt')])
  for (const name of ['Some.app', 'real', 'link.txt', 'app.txt', 'way/b.txt', 'pipe.txt', 'gone.txt']) {
    await assert.rejects(openInSystem(w.shell, at(join(w.dir, name)), true), /not a file, or it is a link|no such file/, name)
    // A folder is shown in the one it is in, and not gone into.
    if (name === 'Some.app' || name === 'real') continue
    await assert.rejects(reveal(w.shell, at(join(w.dir, name))), /not a file, or it is a link|no such file/, name)
  }
  await assert.rejects(openInSystem(w.shell, at('a.txt'), true), /that is no path/)
  assert.deepEqual(w.did, [])
  await reveal(w.shell, at(join(w.dir, 'real')))
  assert.deepEqual(w.did.splice(0), [`reveal ${join(w.dir, 'real')}`])
  // A second name of the same file is a name like the first.
  linkSync(file, join(w.dir, 'second.txt'))
  await openInSystem(w.shell, at(join(w.dir, 'second.txt')), true)
})

test('what the system could not do is said', async (t) => {
  const w = world(t, 'No application is set for it')
  await assert.rejects(openInSystem(w.shell, at(w.file('a.odd')), true), /did not open a\.odd: No application/)
})

test('main opens only what its own daemon says is there, on a click, in a window on it', () => {
  const main = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8')
  const located = /async function located\([^]*?\n}\n/.exec(main)?.[0] ?? ''
  assert.match(located, /if \(remoteOf\(e\)\) throw[^]*byHand\(e, active\)[^]*main\.client\.call\('files\.locate', \{ project, path, \.\.\.\(folder \? \{ folder \} : \{\}\) \}\)/)
  for (const verb of ['openInSystem', 'reveal']) {
    assert.match(main, new RegExp(`${verb}\\(electron\\.shell, await located\\(e, project, path, active${verb === 'reveal' ? ', true' : ''}\\)`))
  }
  assert.equal(main.match(/\.openPath|showItemInFolder/g), null, 'nowhere else')
  // As it is at the call: the click on "Make it" (client/src/files/MakeFile.tsx) counts while its question is there.
  const preload = readFileSync(new URL('../src/preload/preload.ts', import.meta.url), 'utf8')
  assert.match(preload, /openInSystem: \(project: unknown, path: unknown\) => call\('openInSystem', project, path, navigator\.userActivation\.isActive\)/)
  const far = readFileSync(new URL('../src/preload/remote.ts', import.meta.url), 'utf8') + readFileSync(new URL('../src/preload/shared.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(far, /openInSystem|reveal/, 'a window on another computer has neither')
})
