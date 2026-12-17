// The system's own dialogs, from main: a script in the page can neither see nor answer them. Each one's default is
// the safe answer, and a dialog that is closed, fails or never answers counts as that answer.

import type { BrowserWindow, Dialog, MessageBoxOptions } from 'electron'
import type { Approve } from '@agentloft/sdk/protocol.gen.ts'

/** A name the page or the daemon gave, made safe for a system dialog: one line, no control, bidi or zero-width
 * characters, at most 64 characters. */
export function clean(name: string): string {
  const one = name.replace(/[\x00-\x1f\x7f-\x9f\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{feff}]/gu, ' ')
  const t = one.replace(/\s+/g, ' ').trim()
  return t.length > 64 ? `${t.slice(0, 63)}…` : t || 'this project'
}

/** What main itself holds for the project an invite names: its name and its tabs' titles. */
export interface ProjectSeen {
  name: string
  tabs: readonly { terminal: number; title: string }[]
}

const WITHIN = { hour: 'within an hour', day: 'within a day', week: 'within a week' } as const

/** The words of the widening dialog, from main's own model: which project, which tabs, how long the link works. Null
 * when the project, or one of its tabs, is not one main knows: nothing is asked about it. */
export function widenWords(what: Approve, project: ProjectSeen | null): { message: string; detail: string } | null {
  if (what.kind === 'pair') {
    return {
      message: 'Allow agentloft to pair a new device?',
      detail:
        'A sign-in link for another device will be created. That device gets full access to your projects and ' +
        'terminals. Allow it only if you just chose “Pair a device”.',
    }
  }
  if (project === null) return null
  const name = clean(project.name)
  let watch: string
  if (what.scope === 'all') watch = `They can watch every tab of ${name}, including ones you open later.`
  else {
    const titles: string[] = []
    for (const t of [...new Set(what.tabs)].toSorted((a, b) => a - b)) {
      const tab = project.tabs.find((x) => x.terminal === t)
      if (!tab) return null
      titles.push(clean(tab.title || `tab ${t}`))
    }
    const shown = titles.length > 5 ? `${titles.slice(0, 5).join(', ')} and ${titles.length - 5} more` : titles.join(', ')
    watch = `They can watch ${titles.length} ${titles.length === 1 ? 'tab' : 'tabs'} of ${name}: ${shown}.`
  }
  return {
    message: `Allow agentloft to invite a guest to ${name}?`,
    detail: `${watch} The link works once, ${WITHIN[what.expires]}. Allow it only if you just chose “Invite”.`,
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
): Promise<boolean> {
  const words = widenWords(what, project)
  if (!words) return Promise.resolve(false)
  return ask(dialog, w, { ...words, yes: 'Allow', no: 'Don’t Allow' }, mac)
}
