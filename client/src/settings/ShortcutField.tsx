// An entry's shortcut: a field that records the next chord pressed in it, and says what that chord would clash with,
// here and on the other kind of device. A chord is stored by the key's place; its ⌘ is the preset's main key, so it is
// shown as it acts on this device.

import type { EntryId, MenuScope, Preset, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { COMMANDS } from '@agentloft/sdk/commands.ts'
import { conflicts, raw, show, type Found, type Where } from '@agentloft/sdk/keymap.ts'
import { useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Icon, Notice, type Tone } from '../ui/kit.tsx'
import './entries.css'

export interface Note {
  tone: Tone
  title: string
  text: string
}

/** What a chord means for an entry: the notes to show, and whether it may not be saved (`block`). */
export interface Verdict {
  block: boolean
  notes: Note[]
}

const PRESET_WORDS: Record<Preset, string> = { cmd: 'the ⌘ keys', ctrl: 'the Ctrl keys', ctrlShift: 'the Ctrl+Shift keys' }
const SIGNAL: Record<string, string> = {
  KeyC: 'It stops the running program.',
  KeyD: 'It ends the input; in a shell it exits.',
  KeyZ: 'It pauses the running program.',
}

/**
 * The notes for a chord. Refused (Save off): Space or a key without Ctrl, Alt or ⌘; one that would be Ctrl+C, D or Z
 * here; ⌘ where it is not the main key; another entry's very key. Told only: a core key (it wins), a plain Ctrl or Alt
 * key programs use, a key a browser keeps, and whatever clashes only on the other kind of device.
 */
export function verdict(
  s: Shortcut | null,
  w: Where,
  o: { self?: EntryId; scope?: MenuScope; labelOf: (entry: EntryId) => string; kept?: boolean },
): Verdict {
  if (s === null) return { block: false, notes: [] }
  const k = show(s, w)
  const add = w.preset === 'cmd' ? '⌘, Ctrl or Alt' : 'Ctrl or Alt'
  // A key pressed here with ⌘ (Super) where ⌘ is not the main key is refused. A key the entry already has keeps its ⌘,
  // which means this computer's main key.
  if (s.meta && w.preset !== 'cmd' && !o.kept) {
    return {
      block: true,
      notes: [{ tone: 'error', title: `${w.mac ? '⌘' : 'Super'} is not an app key here`, text: `With ${PRESET_WORDS[w.preset]}, use ${add}.` }],
    }
  }
  const found = conflicts(s, w, o.self, o.scope)
  const why = found[0]?.what
  if (why?.kind === 'never' && why.why !== 'signal') {
    return {
      block: true,
      notes: [
        why.why === 'space'
          ? { tone: 'error', title: 'Space alone is never a shortcut', text: `Holding Space is how you dictate. Add ${add}.` }
          : { tone: 'error', title: `${k} alone would stop you typing it`, text: `Add ${add}.` },
      ],
    }
  }
  const notes: Note[] = []
  let block = false
  for (const f of found) {
    if (f.on === 'here') {
      const n = hereNote(f, s, k, w, o)
      // A kept ⌘ key that is Ctrl+C, D or Z here is no key on this computer, and still the entry's on the others.
      const keptSignal = o.kept && f.what.kind === 'never'
      if (n.block && !keptSignal) block = true
      notes.push(keptSignal ? { ...n.note, tone: 'warn', text: 'It has no key on this computer; it keeps it on the others.' } : n.note)
    } else {
      notes.push(otherNote(f, s, w, o.labelOf))
    }
  }
  return { block, notes }
}

function hereNote(
  f: Found,
  s: Shortcut,
  k: string,
  w: Where,
  o: { labelOf: (entry: EntryId) => string },
): { block: boolean; note: Note } {
  const c = f.what
  switch (c.kind) {
    case 'never':
      return {
        block: true,
        note: { tone: 'error', title: `${k} always reaches the program`, text: `${SIGNAL[s.code] ?? ''} Pick another.`.trim() },
      }
    case 'core':
      return {
        block: false,
        note: {
          tone: 'warn',
          title: `${k} is “${COMMANDS[c.id].label}”`,
          text: 'Core keys win, so this entry would get no key. Pick another, or keep it and use the menu.',
        },
      }
    case 'entry': {
      const theirs = w.entries.find((x) => x.entry === c.entry)?.shortcut
      const equal = theirs !== undefined && sameShortcut(theirs, s)
      return equal
        ? {
            block: true,
            note: {
              tone: 'error',
              title: `${k} is “${o.labelOf(c.entry)}”’s`,
              text: 'Two entries cannot share a key. Pick another, or remove it there first.',
            },
          }
        : {
            block: false,
            note: {
              tone: 'warn',
              title: `${k} is also “${o.labelOf(c.entry)}”’s here`,
              text: 'The first in the menu wins, so this entry gets no key on this computer.',
            },
          }
    }
    case 'program':
      return {
        block: false,
        note: {
          tone: 'warn',
          title: `Programs will no longer get ${k}`,
          text: `In a shell it ${c.does}. With this shortcut it opens this entry instead, in every tab.`,
        },
      }
    case 'browser':
      return {
        block: false,
        note: {
          tone: 'info',
          title: `A browser keeps ${k}`,
          text: 'It works in the desktop app. In a browser this entry has no key; it is still in the + menu.',
        },
      }
  }
}

function otherNote(f: Found, s: Shortcut, w: Where, labelOf: (entry: EntryId) => string): Note {
  const there = { mac: !w.mac, preset: w.otherPreset }
  const k = show(s, there)
  const head = `With ${PRESET_WORDS[w.otherPreset]} this is ${k}`
  const title = w.mac ? 'On Linux and other computers' : 'On Macs'
  const c = f.what
  const text =
    c.kind === 'never'
      ? `${head}, which always reaches the program: there this entry has no key.`
      : c.kind === 'core'
        ? `${head}, the key of “${COMMANDS[c.id].label}”: there this entry has no key.`
        : c.kind === 'entry'
          ? `${head}, which “${labelOf(c.entry)}” has too: the first in the menu wins there.`
          : c.kind === 'program'
            ? `${head}, which ${c.does} in a shell.`
            : `${head}, which a browser keeps: there it works in the desktop app only.`
  return { tone: 'warn', title, text }
}

function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta
}

/** A chord as keys: "⇧⌘D", or "Ctrl+Shift+D". */
export function Keys({ s, where }: { s: Shortcut; where: Pick<Where, 'mac' | 'preset'> }) {
  return (
    <span className="keys">
      <kbd>{show(s, where)}</kbd>
    </span>
  )
}

/**
 * Click, then press the keys. Tab alone moves on; Esc stops listening; Backspace clears. A lone modifier waits for the
 * key. What is pressed is shown even when it cannot be saved, with the reason.
 */
export function ShortcutField({
  value,
  onChange,
  where: w,
  verdict: v,
  label = 'Shortcut',
  words,
  free = true,
  clear = true,
  help = 'Optional. Recorded by the key’s place on the keyboard, so it works with any layout.',
}: {
  value: Shortcut | null
  onChange: (s: Shortcut | null) => void
  where: Where
  verdict: Verdict
  label?: string
  /** The key as it is shown, where it stands for several. */
  words?: string | null
  /** Whether to say that a key with no note is free. */
  free?: boolean
  /** Whether it has its own Clear. */
  clear?: boolean
  help?: string
}) {
  const id = useId()
  const [listening, setListening] = useState(false)
  const onKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return e.currentTarget.blur()
    if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return onChange(null)
    const s = raw(e.nativeEvent)
    if (s) onChange(s)
  }
  return (
    <div className="al-field">
      <span className="al-label" id={`${id}-l`}>
        {label}
      </span>
      <div className="krow">
        <button
          type="button"
          id={`${id}-b`}
          className={`krec${listening ? ' rec' : ''}`}
          // Named by its label, then by what it shows (WCAG 2.5.3: the words a person sees are in the name).
          aria-labelledby={`${id}-l ${id}-b`}
          aria-describedby={`${id}-m`}
          onKeyDown={onKey}
          onFocus={() => setListening(true)}
          onBlur={() => setListening(false)}
          data-autofocus={clear ? undefined : ''}
        >
          {value ? words ? <span className="keys"><kbd>{words}</kbd></span> : <Keys s={value} where={w} /> : <span className="ph">{listening ? 'Press the keys…' : 'Click, then press the keys'}</span>}
        </button>
        {value && clear ? (
          <button type="button" className="al-small al-ghost" onClick={() => onChange(null)}>
            Clear
          </button>
        ) : null}
      </div>
      <div className="kmsg" id={`${id}-m`} aria-live="polite">
        {v.notes.map((n) => (
          <Notice key={n.title + n.text} tone={n.tone} title={n.title}>
            {n.text}
          </Notice>
        ))}
        {value && free && v.notes.length === 0 ? (
          <div className="kok">
            <Icon name="check" />
            {words ?? show(value, w)} is free
          </div>
        ) : null}
      </div>
      <span className="al-help">{help}</span>
    </div>
  )
}
