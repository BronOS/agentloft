// The keys a plugin page is told about: the app's own, which it forwards instead of using, and the ones its plugin
// declared, which it keeps. The app's keys and the person's own choices win: a chord the person gave to anything (a
// plugin command in Settings › Keyboard included) is taken from what the page may keep.

import { sameKeys } from '@agentloft/sdk/keymap.ts'
import type { Shortcut } from '@agentloft/sdk/commands.ts'

/** `app`: the app's chords in this window; `chosen`: the chords the person gave plugin commands; `declared`: the
 * chords the view's plugin declared for its page. */
export function pageKeys(app: readonly Shortcut[], chosen: readonly Shortcut[], declared: readonly Shortcut[]): { app: Shortcut[]; declared: Shortcut[] } {
  const taken = [...app, ...chosen]
  return { app: taken, declared: declared.filter((d) => !taken.some((t) => sameKeys(t, d))) }
}
