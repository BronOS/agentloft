// The system's own dialogs, from main: a script in the page can neither see nor answer them. Each one's default is
// the safe answer, and a dialog that is closed, fails or never answers counts as that answer.

import type { BrowserWindow, Dialog, MessageBoxOptions } from 'electron'
import type { Approve, NetworkSettings, Permission, Staged } from '@agentloft/sdk/protocol.gen.ts'

/** A name the page or the daemon gave, made safe for a system dialog: one line, no control, bidi or zero-width
 * characters, at most 64 characters. */
export function clean(name: string, empty = 'this project', max = 64): string {
  const one = name.replace(/[\x00-\x1f\x7f-\x9f\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{feff}]/gu, ' ')
  const t = one.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t || empty
}

/** What main itself read from the daemon for a plugin's approval: never the page's words. */
export interface PluginSeen {
  /** The installed plugin's name (a setting, guests' sight). */
  name?: string
  /** The project's name, when the approval is for one. */
  project?: string
  /** `plugin.staged`: what an install would be. */
  staged?: Staged
  /** `plugin.settings.grant { preview }`: what saving the setting allows. */
  permission?: Permission
}

/** The most permissions one install dialog lists; the rest are counted (the window's own dialog lists each). */
export const MAX_PERMISSIONS = 12

/** The most characters of a line about the files a plugin takes over: the daemon's are under 300. What it takes, and from
 * whom, stands at its end, so a longer line is counted and not cut. */
const MAX_TAKES = 400

/** The most characters of what a setting allows: a list of folders or hosts is one line. */
const MAX_GRANT = 2000

/** A permission's words on one line, its code parts in quotes. */
export function permissionLine(p: Permission, max = 160): string {
  return clean(p.text.map((w) => (typeof w === 'string' ? w : `“${w.code}”`)).join(''), '', max)
}

/** What the daemon adds to a permission (that a server may be on the person's own network), on a line of its own. */
const warning = (p: Permission): string => (p.more ? `\n   ${clean(p.more, '', Infinity)}` : '')

function pluginWords(what: Exclude<Approve, { kind: 'pair' | 'invite' | 'folder' | 'network' }>, seen: PluginSeen): { message: string; detail: string } | null {
  if (what.kind === 'install') {
    const st = seen.staged
    // The approval binds to the manifest the daemon staged: a page naming another one gets nothing asked.
    if (!st || st.stage !== what.stage || st.manifestHash !== what.manifestHash) return null
    const name = clean(st.plugin.name, 'this plugin')
    const version = clean(st.plugin.version, '?', 32)
    // What the page chose must be the stage's to choose: a choice about data there is not, or none about data there is,
    // gets nothing asked (the daemon would refuse it too).
    if ((st.oldData === undefined) !== (what.oldData === undefined)) return null
    if (what.enableIn !== undefined && !seen.project) return null
    if (what.openTypes === false && !st.takes?.length) return null
    const where = (s: Staged['source']) =>
      s.kind === 'linked' || s.kind === 'bundled'
        ? `the folder ${clean(s.path, '?', 160)}`
        : `${clean(s.url, '?', 160)} at ${clean(s.tag, '?', 64)}`
    const from = where(st.source)
    const verb = st.downgrade ? `go back to ${name} ${version}` : st.installed ? `update ${name} to ${version}` : `install ${name} ${version}`
    const listed = st.permissions.slice(0, MAX_PERMISSIONS).map((p) => `• ${permissionLine(p)}${p.new ? ' (new)' : ''}${warning(p)}`)
    const more = st.permissions.length - listed.length
    const may = st.permissions.length
      ? `It may:\n${listed.join('\n')}\n${more > 0 ? `…and ${more} more, listed in agentloft’s window.\n` : ''}`
      : 'It asks for no permissions.\n'
    // Data an earlier install from elsewhere left (its sign-ins too): the new code reads it if kept (ADR 0030).
    const old = st.oldData
      ? what.oldData === 'keep'
        ? `It keeps the data and sign-ins ${name} left when installed from ${where(st.oldData.source)}: this code can read them.\n`
        : `It deletes the data ${name} left when installed from ${where(st.oldData.source)}.\n`
      : ''
    // The kinds of file it takes over from what opens them today, unless the person said no.
    const takes = st.takes ?? []
    const shown = takes.map((t) => clean(t, '?', Infinity)).filter((t) => t.length <= MAX_TAKES).slice(0, MAX_PERMISSIONS)
    const over = takes.length - shown.length
    const opens = !takes.length
      ? ''
      : what.openTypes === false
        ? 'Files open as before: it is only offered under “Open with…”.\n'
        : `From now on it:\n${shown.map((t) => `• ${t}`).join('\n')}\n${over > 0 ? `…and ${over} more, listed in agentloft’s window.\n` : ''}`
    const on = what.enableIn !== undefined ? `It is turned on in ${clean(seen.project!)}.\n` : ''
    return {
      message: `Allow agentloft to ${verb}?`,
      detail: `From ${from}.\n${may}${opens}${old}${on}Allow it only if you just chose to install it.`,
    }
  }
  if (!seen.name) return null
  const plugin = clean(seen.name, 'this plugin')
  if (what.kind === 'settingsGrant') {
    if (!seen.permission || (what.project !== undefined && !seen.project)) return null
    const where = what.project ? `in ${clean(seen.project!)}` : 'in every project it is on'
    // What it is granted is a path or an address, whose end counts: one too long to show whole is not asked about here.
    const line = permissionLine(seen.permission, Infinity)
    if (line.length > MAX_GRANT) return null
    const more = seen.permission.more ? `\n${clean(seen.permission.more, '', MAX_TAKES)}` : ''
    return {
      message: `Allow ${plugin} more access?`,
      detail: `Saving this setting lets it ${where}:\n• ${line}${more}\nAllow it only if you just saved a setting of ${plugin}.`,
    }
  }
  if (!seen.project) return null
  const project = clean(seen.project)
  return {
    message: `Allow guests of ${project} to see ${plugin}?`,
    detail: `Guests invited to see everything in ${project} get ${plugin}’s views as tabs, read only. Allow it only if you just turned on “Guests see it”.`,
  }
}

/** A question's words. */
export interface Words {
  message: string
  detail: string
}

/** Text that is not to be mistaken for another: what cannot be seen in it is written out, as `\u{202e}`. */
const seen = (s: string): string => s.replaceAll('\\', '\\\\').replace(/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, written)
const written = (c: string): string => `\\u{${c.codePointAt(0)!.toString(16)}}`
/** The same for a name: its spaces too, where they are more than one or at an end. */
const wholeName = (s: string): string => seen(s).replace(/^ +| +$| {2,}/g, (run) => written(' ').repeat(run.length))
/** The same for a program, a path or a site: whatever is not ASCII, since letters of two alphabets look alike. */
const wholeCode = (s: string): string => wholeName(s).replace(/[^\x20-\x7e]/gu, written)

/** One update's lines: its id beside the name it gives itself, and every permission it newly asks for, all whole. */
function updateLines(s: Staged): string[] {
  const which = `${wholeName(s.plugin.name)} (${wholeCode(s.plugin.id)}) ${wholeCode(s.installed?.version ?? '')} to ${wholeCode(s.plugin.version)}`
  if (!s.permissions.length) return [`• ${which}`]
  return [
    `${which} may now also:`,
    ...s.permissions.map((p) => `• ${p.text.map((w) => (typeof w === 'string' ? seen(w) : `“${wholeCode(w.code)}”`)).join('')}${warning(p)}`),
  ]
}

/** The order the updates are shown in, and the one in which the yes for them is good: those that ask for more first. */
export const inOrder = (all: readonly Staged[]): Staged[] => [...all.filter((s) => s.permissions.length), ...all.filter((s) => !s.permissions.length)]

/** Question `n` of `of` about `part`. */
function wordsFor(part: readonly Staged[], n: number, of: number): Words {
  const more = part.filter((s) => s.permissions.length).map((s) => `${updateLines(s).join('\n')}\n\n`)
  const none = part.filter((s) => !s.permissions.length).flatMap(updateLines)
  return {
    message: `Allow agentloft to update ${part.length === 1 ? '1 plugin' : `${part.length} plugins`}?${of > 1 ? ` (question ${n} of ${of})` : ''}`,
    detail:
      more.join('') +
      (none.length ? `${none.length === 1 ? 'This one asks' : 'These ask'} for nothing new:\n${none.join('\n')}\n\n` : '') +
      (of > 1 ? 'Nothing is updated before you allow each question. ' : '') +
      'Allow it only if you just chose to update your plugins.',
  }
}

/** The most rows of one question about several updates, its first and last lines and the empty ones included. */
export const MAX_ROWS = 34
/** Where a line wraps, at the latest: macOS gives the detail some 40 characters, and the message, in bold, some 30. */
const WIDTH = { message: 30, detail: 40 }

/** The rows `text` takes in lines of `width`, broken between words where that is possible; spaces at a line's start count. */
function rowsOf(text: string, width: number): number {
  let rows = 0
  for (const line of text.split('\n')) {
    rows++
    // What the row holds; -1: nothing yet, so no space comes before the word.
    let used = -1
    for (const word of line.split(' ')) {
      const n = [...word].reduce((sum, c) => sum + (c <= '\u{ff}' ? 1 : 2), 0)
      if (used + 1 + n <= width) used += 1 + n
      else {
        if (used >= 0) rows++
        rows += Math.max(0, Math.ceil(n / width) - 1)
        used = n % width || (n && width)
      }
    }
  }
  return rows
}
export const rows = (w: Words): number => rowsOf(w.message, WIDTH.message) + rowsOf(w.detail, WIDTH.detail)

const from = (s: Staged['source']): string | null => ('url' in s ? s.url : null)

/** Whether an update may share a question with others: a newer version from the plugin's own repository, with nothing to
 * choose, and short enough to be shown whole. Any other has its own question. */
export function fitsTogether(s: Staged): boolean {
  if (!s.installed || s.downgrade || s.oldData || s.takes?.length) return false
  if (from(s.source) === null || from(s.source) !== from(s.installed.source)) return false
  return rows(wordsFor([s], 999, 999)) <= MAX_ROWS
}

/** The questions for all plugins of one "Update all", from what the daemon says of each: as many as it takes to hide
 * nothing. Null when one of them does not belong in it. */
export function updateWords(all: readonly Staged[]): Words[] | null {
  if (!all.length || !all.every(fitsTogether)) return null
  const whole = wordsFor(inOrder(all), 1, 1)
  if (rows(whole) <= MAX_ROWS) return [whole]
  const parts: Staged[][] = []
  for (const s of inOrder(all)) {
    const last = parts.at(-1)
    if (last && rows(wordsFor([...last, s], 999, 999)) <= MAX_ROWS) last.push(s)
    else parts.push([s])
  }
  return parts.map((part, i) => wordsFor(part, i + 1, parts.length))
}

/** What main itself holds for the project an invite or a folder names: its name and its tabs' titles. */
export interface ProjectSeen {
  name: string
  tabs: readonly { terminal: number; title: string }[]
}

/** The most tabs one invite dialog lists; an invite for more asks for every tab instead. */
export const MAX_LISTED = 8

/** The most characters of a value the network dialog shows: a longer one could hide its end, so it is not asked. */
const MAX_VALUE = 300

const sameNetwork = (a: NetworkSettings, b: NetworkSettings): boolean => a.listen === b.listen && a.port === b.port && a.allow === b.allow && a.publicUrl === b.publicUrl

/** Each value that changes, before and after: what main read from the daemon, and what the approval covers. */
function networkWords(now: NetworkSettings, next: NetworkSettings): { message: string; detail: string } | null {
  const rows: [string, string, string][] = [
    ['Listen address', now.listen, next.listen],
    ['Port', String(now.port), String(next.port)],
    ['Allowed IPs', now.allow || 'any', next.allow || 'any'],
    ['Public URL', now.publicUrl || 'none', next.publicUrl || 'none'],
  ]
  const changed = rows.filter(([, a, b]) => a !== b)
  if (!changed.length || changed.some(([, , b]) => b.length > MAX_VALUE)) return null
  return {
    message: 'Change the daemon’s network settings?',
    detail: `${changed.map(([what, a, b]) => `${what}: ${clean(a, '?', MAX_VALUE)} → ${clean(b, '?', MAX_VALUE)}`).join('\n')}\nAllow it only if you just saved them in Settings.`,
  }
}

const WITHIN = { hour: 'within an hour', day: 'within a day', week: 'within a week' } as const

/** The words of the widening dialog, from main's own model: which project, which tabs, how long the link works. Null
 * when the project, or one of its tabs, is not one main knows: nothing is asked about it. */
export function widenWords(what: Approve, project: ProjectSeen | null, plugin: PluginSeen | null = null, network: NetworkSettings | null = null): { message: string; detail: string } | null {
  if (what.kind === 'network') return network && sameNetwork(network, what.was) ? networkWords(network, what.settings) : null
  if (what.kind === 'pair') {
    return {
      message: 'Allow a new client to connect?',
      detail:
        'A one-time link will be made for another browser or app. It can then do everything you can here: open your ' +
        'projects, and type in your terminals. Allow it only if you just chose “Allow a client”.',
    }
  }
  if (what.kind === 'folder') {
    if (project === null) return null
    if (what.change) {
      return {
        message: `Allow agentloft to change files in “${clean(what.folder, '?', 160)}”?`,
        detail: `What you type in a file from this folder is saved there, in any file you open from it in ${clean(project.name)}. Allow it only if you just chose “Allow changes”.`,
      }
    }
    return {
      message: `Allow agentloft to show files from “${clean(what.folder, '?', 160)}” in ${clean(project.name)}?`,
      detail: `Pages and files opened in ${clean(project.name)} can show any file in this folder, and change none. Allow it only if you just chose “Show this folder”.`,
    }
  }
  // A plugin's install, a granting setting and guests' sight of a plugin: worded from what main read from the daemon.
  if (what.kind !== 'invite') return plugin ? pluginWords(what, plugin) : null
  if (project === null) return null
  const name = clean(project.name)
  let watch: string
  if (what.scope === 'all') watch = `They can watch every tab of ${name}, including ones you open later.`
  else {
    const ids = [...new Set(what.tabs)].toSorted((a, b) => a - b)
    // Every tab the approval covers is named: more than a dialog can list is not asked about at all.
    if (ids.length > MAX_LISTED) return null
    const named: { terminal: number; title: string }[] = []
    for (const t of ids) {
      const tab = project.tabs.find((x) => x.terminal === t)
      if (!tab) return null
      named.push({ terminal: t, title: clean(tab.title, `tab ${t}`) })
    }
    // A program sets its own title, so the title alone does not say which tab: each is named with its number too.
    const lines = named.map((n) => `• ${n.title} #${n.terminal}`)
    watch = `They can watch ${ids.length} ${ids.length === 1 ? 'tab' : 'tabs'} of ${name}:\n${lines.join('\n')}\n`
  }
  return {
    message: `Allow agentloft to invite a guest to ${name}?`,
    detail: `${watch}${watch.endsWith('\n') ? '' : ' '}The link works once, ${WITHIN[what.expires]}. Allow it only if you just chose “Invite”.`,
  }
}

export interface Question {
  message: string
  detail: string
  /** The button that says yes; the other one is `no`, the default. */
  yes: string
  no: string
}

/** The buttons in the system's order: on macOS yes first and no as the default on the right; on Linux no first. */
export function buttons(q: Question, mac: boolean): { buttons: string[]; yes: number; no: number } {
  return mac ? { buttons: [q.yes, q.no], yes: 0, no: 1 } : { buttons: [q.no, q.yes], yes: 1, no: 0 }
}

/** Asks with a system dialog attached to `w`. True only for the yes button; Esc, closing it or a failure is no. */
export async function ask(dialog: Pick<Dialog, 'showMessageBox'>, w: BrowserWindow | null, q: Question, mac: boolean): Promise<boolean> {
  const b = buttons(q, mac)
  const options: MessageBoxOptions = {
    type: 'warning',
    message: q.message,
    detail: q.detail,
    buttons: b.buttons,
    defaultId: b.no,
    cancelId: b.no,
    noLink: true,
    normalizeAccessKeys: false,
  }
  try {
    const r = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options)
    return r.response === b.yes
  } catch {
    return false
  }
}

/** D2: the confirmation before a desktop window widens access. */
export function confirmWiden(
  dialog: Pick<Dialog, 'showMessageBox'>,
  w: BrowserWindow | null,
  what: Approve,
  project: ProjectSeen | null,
  mac: boolean,
  plugin: PluginSeen | null = null,
  network: NetworkSettings | null = null,
): Promise<boolean> {
  const words = widenWords(what, project, plugin, network)
  if (!words) return Promise.resolve(false)
  return ask(dialog, w, { ...words, yes: 'Allow', no: 'Don’t Allow' }, mac)
}

/** What main reads to word its dialog, from the daemon or its own model. A read that fails or finds nothing is a
 * failure the window shows, never a quiet no: null from `widen` means only that the person said no. */
export async function readForDialog<T>(what: string, read: () => Promise<T | null> | T | null): Promise<T> {
  let found: T | null
  try {
    found = await read()
  } catch (e) {
    throw new Error(`agentloft could not read ${what}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (found === null) throw new Error(`agentloft could not read ${what}`)
  return found
}
