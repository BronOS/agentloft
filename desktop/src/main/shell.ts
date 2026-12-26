// A project's file in the system's own app, and in Finder or the file manager (ADR 0055): only for a window on this
// computer's daemon, and only on a click. Where the file is comes from the daemon, for the project and the path in it;
// main looks at what is there itself, and never opens what would run instead of being shown: that is only revealed.
//
// The system takes a path, not an open file, so what is there could still change in the moment between the look and the
// opening. Whoever can do that writes in the project as the person already.

import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'
import type { FilesLocateResult } from '@agentloft/sdk/protocol.gen.ts'

/** What of Electron's `shell` this uses: a stand-in in the tests. */
export interface SystemShell {
  /** Its answer is what went wrong, empty when nothing did. */
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
}

/** Endings whose default app runs the file, installs it, mounts it, or goes where it points. Both systems' are refused on
 * either: a program that opens the other's may be installed. */
const RUNS = new Set(
  [
    // Programs, and scripts an app runs on opening them.
    'app command tool terminal term action workflow wflow scpt scptd applescript osax jxa shortcut prefpane saver kext jar jnlp class',
    'sh bash zsh fish csh tcsh ksh ash dash py pyw pyc pyz pyzw rb pl php lua tcl ps1 psm1 bat cmd com exe msi scr vbs vbe wsf hta reg cpl',
    'desktop appimage run',
    // Disk images, installers and settings.
    'dmg smi iso img cdr sparseimage sparsebundle toast pkg mpkg xip deb rpm flatpak flatpakref flatpakrepo snap vsix xpi mobileconfig configprofile provisionprofile',
    // Files that only point somewhere else.
    'webloc inetloc fileloc ftploc mailloc afploc vncloc url lnk',
  ].flatMap((line) => line.split(' ')),
)

/** How the files begin that a system runs, whatever they are called: a script, and Linux's, macOS's and Windows' programs. */
const PROGRAMS = ['2321', '7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'cafebabf', 'bebafeca', 'bfbafeca', '4d5a']
/** A macOS alias: a file that opens as the one it points to. */
const ALIAS = Buffer.from('book\0\0\0\0mark\0\0\0\0', 'latin1')

/** Whether the file would run, or open something else than itself. */
async function runs(path: string, is: Stats): Promise<boolean> {
  // A name like `.command` is all ending.
  const name = basename(path).toLowerCase()
  const ending = extname(name) || (name.startsWith('.') ? name : '')
  if ((is.mode & 0o111) !== 0 || RUNS.has(ending.slice(1).trim())) return true
  // macOS: an old alias, or the app the file asks for, is in the file's second fork. A text or a picture has none.
  const fork = await lstat(`${path}/..namedfork/rsrc`).catch(() => null)
  if (fork && fork.size > 0) return true
  // Only what was looked at above: a link put there since is not followed, and a pipe is not waited for.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const now = await file.stat()
    if (!now.isFile() || now.dev !== is.dev || now.ino !== is.ino) return true
    const start = Buffer.alloc(ALIAS.length)
    const { bytesRead } = await file.read(start, 0, start.length, 0)
    const hex = start.subarray(0, bytesRead).toString('hex')
    return PROGRAMS.some((p) => hex.startsWith(p)) || start.equals(ALIAS)
  } finally {
    await file.close()
  }
}

/** The file the daemon named, as it is now: a plain file by its own name, with no link anywhere on the way; or a `folder`,
 * where one is only shown. */
async function there(path: string, folder = false): Promise<Stats> {
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('that is no path')
  const is = await lstat(path).catch(() => null)
  if (!is) throw new Error('there is no such file')
  if (!(is.isFile() || (folder && is.isDirectory())) || (await realpath(path).catch(() => null)) !== path) throw new Error('that is not a file, or it is a link')
  return is
}

/** Opens the file with the system's app for its kind. Refused with words for the person. */
export async function openInSystem(shell: SystemShell, at: FilesLocateResult, mac: boolean): Promise<void> {
  const [name, instead] = [basename(at.path), mac ? 'Reveal in Finder' : 'Show in file manager']
  const is = await there(at.path)
  if (await runs(at.path, is)) throw new Error(`${name} could run something instead of being shown, so agentloft does not open it. ${instead} is there for it.`)
  if (at.ownApp) throw new Error(`${name} names an app of its own to be opened with, so agentloft does not open it. ${instead} is there for it.`)
  const failed = await shell.openPath(at.path)
  if (failed) throw new Error(`The system did not open ${name}: ${failed}`)
}

/** Shows the file or the folder in the one it is in. Nothing is opened, so any will do. */
export async function reveal(shell: SystemShell, at: FilesLocateResult): Promise<void> {
  await there(at.path, true)
  shell.showItemInFolder(at.path)
}
