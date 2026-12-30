// The keys a plugin page is told about: the app's own, which it forwards instead of using, and the ones its plugin
// declared, which it keeps. The app's keys and the person's own choices win: a chord the person gave to anything (a
// plugin command in Settings › Keyboard included) is taken from what the page may keep.
//
// One key is both: ⌘B is bold while a text is typed in, and the left panel's everywhere else (ADR 0079). A page that changes
// its file is told of it, and says at each press whether it used it.

import { holderOf, parse, sameKeys, type Where } from '@agentloft/sdk/keymap.ts'
import type { Shortcut } from '@agentloft/sdk/commands.ts'

export interface PageKeys {
  /** The app's, which the page sends on. */
  app: Shortcut[]
  declared: Shortcut[]
  /** The one of `app` that is bold's in a text. */
  bold?: Shortcut
}

const BOLD = parse('Meta+KeyB')

/** The key for bold among the chords a page is told (`app`): only the left panel's, as the ⌘ scheme gives it. None when the person
 * gave that key to anything themselves, the left panel included: it is that one's then, also in a text. */
export function boldKey(app: readonly Shortcut[], w: Where): Shortcut | undefined {
  const [key, another] = app.filter((k) => sameKeys(k, BOLD))
  return !another && w.keys?.leftPanel === undefined && holderOf(BOLD, w) === 'leftPanel' ? key : undefined
}

/** `app`: the app's chords in this window; `chosen`: the chords the person gave plugin commands; `declared`: the
 * chords the view's plugin declared for its page. */
export function pageKeys(app: readonly Shortcut[], chosen: readonly Shortcut[], declared: readonly Shortcut[]): PageKeys {
  const taken = [...app, ...chosen]
  return { app: taken, declared: declared.filter((d) => !taken.some((t) => sameKeys(t, d))) }
}
