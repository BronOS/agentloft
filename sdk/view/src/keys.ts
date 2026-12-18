// Which chord a key press is, by the app's own rule (sdk/src/keymap.ts): a chord on a letter key matches by the letter
// typed, or by its place when the letter is not a Latin one (Dvorak keeps its letters, a Russian layout gives the US
// ones); every other key matches by its place.

import type { Chord } from './types.ts'

export interface KeyLike {
  readonly code: string
  readonly key: string
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly metaKey: boolean
}

function letterOf(e: KeyLike): string | null {
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase()
  if (/^[\x20-\x7e]$/.test(e.key)) return null
  const m = /^Key([A-Z])$/.exec(e.code)
  return m ? m[1]! : null
}

export function matches(chord: Chord, e: KeyLike): boolean {
  if (chord.ctrl !== e.ctrlKey || chord.alt !== e.altKey || chord.shift !== e.shiftKey || chord.meta !== e.metaKey) {
    return false
  }
  const letter = /^Key([A-Z])$/.exec(chord.code)
  return letter ? letterOf(e) === letter[1] : chord.code === e.code
}

export function find(chords: readonly Chord[], e: KeyLike): Chord | undefined {
  return chords.find((c) => matches(c, e))
}
