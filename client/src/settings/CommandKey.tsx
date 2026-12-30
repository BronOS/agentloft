// Settings › Keyboard: the person's own key for one of the app's commands. A row of the table may hold several that change
// as one (the four arrows, projects 1 to 9): the keys held are theirs, each one's last key stays its own. A key another
// command has may be taken from it.

import type { CommandKeys } from '@agentloft/sdk/client-settings.ts'
import { COMMANDS, type CommandId, type Shortcut } from '@agentloft/sdk/commands.ts'
import { chord, conflicts, holderOf, presetKey, sameKeys, show, type Where } from '@agentloft/sdk/keymap.ts'
import { useState, type ReactNode } from 'react'
import { Dialog } from '../ui/dialog.tsx'
import { ShortcutField, verdict, type Note, type Verdict } from './ShortcutField.tsx'

/** One row of the table: a command, or several shown as one ("Go to project 1 … 9", the four arrows). */
export type TableRow = { label: string; note?: string; ids: CommandId[]; join?: 'range' | 'arrows' }

const LAST = { arrows: /^Arrow(Left|Right|Up|Down)$/, range: /^Digit[1-9]$/ }

/** A row's keys in words, from one of them: "⌥⌘←→↑↓", "⌘1…9". */
export function rowWords(r: Pick<TableRow, 'join'>, one: string): string {
  if (r.join === 'range') return one.replace(/[1-9]$/, '1…9')
  return r.join === 'arrows' ? one.replace(/[←→↑↓]$/, '←→↑↓') : one
}

/** The row's commands with the keys pressed, each with its own last key; null: not a key such a row can have. */
function spread(r: TableRow, s: Shortcut, w: Where): Map<CommandId, Shortcut> | null {
  if (!r.join) return new Map(r.ids.map((id) => [id, s]))
  if (!LAST[r.join].test(s.code)) return null
  return new Map(r.ids.map((id) => [id, { ...s, code: presetKey(id, w)!.code }]))
}

const isPreset = (id: CommandId, s: Shortcut, w: Where) => {
  const [k, usual] = [chord(s, w.preset), presetKey(id, w)]
  return k !== null && usual !== null && sameKeys(k, usual)
}

/** The commands of other rows that have these keys now. */
function takenFrom(r: TableRow, keys: ReadonlyMap<CommandId, Shortcut>, w: Where): CommandId[] {
  return [...new Set([...keys.values()].flatMap((s) => holderOf(s, w, r.ids) ?? []))]
}

/** The person's keys once the row has these (null: none). Another command's own key goes; one it had from the scheme it
 * lacks for as long as it is given here (`coreKeys`). */
export function withKey(r: TableRow, s: Shortcut | null, w: Where, now: CommandKeys): CommandKeys {
  const next = { ...now }
  const keys = s && spread(r, s, w)
  if (s && !keys) return now
  if (keys) for (const id of takenFrom(r, keys, w)) if (next[id]) next[id] = null
  for (const id of r.ids) {
    const mine = keys?.get(id) ?? null
    if (mine && isPreset(id, mine, w)) delete next[id]
    else next[id] = mine
  }
  return next
}

/** macOS's own: hide, minimise and quit. */
const SYSTEM = new Set(['KeyH', 'KeyM', 'KeyQ'])

const refused = (title: string, text: string): Verdict & { takes: boolean } => ({ block: true, takes: false, notes: [{ tone: 'error', title, text }] })

/** What a key means for a row: refused (Save off), told, or another command's to take. */
export function commandVerdict(r: TableRow, s: Shortcut | null, w: Where, rows: readonly TableRow[], entryLabel: (id: string) => string, pluginLabel: (p: { plugin: string; action: string }) => string): Verdict & { takes: boolean } {
  if (s === null) return { block: false, takes: false, notes: [{ tone: 'info', title: 'It will have no key', text: 'Its button or menu item still works.' }] }
  // A key that is no shortcut at all is refused in the same words as an entry's.
  const bare = verdict(s, { ...w, entries: [], keys: {} }, { labelOf: entryLabel })
  if (bare.block) return { ...bare, notes: bare.notes.filter((n) => n.tone === 'error'), takes: false }
  if (w.mac && s.meta && !s.ctrl && !s.alt && !s.shift && SYSTEM.has(s.code)) return refused(`macOS uses ${show(s, w)}`, 'Pick another.')
  const keys = spread(r, s, w)
  if (!keys) return refused(r.join === 'arrows' ? 'Press an arrow with them' : 'Press a number from 1 to 9 with them', 'They change together.')
  const notes: Note[] = []
  const k = rowWords(r, show(s, w))
  const taken = [...new Set(takenFrom(r, keys, w).map((id) => rows.find((x) => x.ids.includes(id))?.label ?? COMMANDS[id].label))]
  if (taken.length) notes.push({ tone: 'warn', title: `${k} is ${taken.map((t) => `“${t}”`).join(' and ')} now`, text: 'If you take it, that command has no key until you give it another.' })
  const once = new Set<string>()
  const add = (n: Note) => {
    if (!once.has(n.title)) notes.push(n)
    once.add(n.title)
  }
  for (const [id, one] of keys) {
    const name = show(one, w)
    for (const { on, what } of conflicts(one, w)) {
      if (on !== 'here') continue
      if (what.kind === 'entry') add({ tone: 'warn', title: `${name} is “${entryLabel(what.entry)}” in the New tab menu`, text: 'The app’s own commands win, so that entry would get no key.' })
      // The scheme's own keys are told on the page, once.
      if (what.kind === 'program' && !isPreset(id, one, w)) add({ tone: 'warn', title: `Programs will no longer get ${k}`, text: r.join ? 'It runs these commands instead, in every tab.' : `In a shell it ${what.does}. With this key it runs this command instead, in every tab.` })
      if (what.kind === 'browser' && !isPreset(id, one, w)) add({ tone: 'info', title: `A browser keeps ${name}`, text: 'It works in the desktop app. In a browser this command has no key.' })
    }
    const mine = chord(one, w.preset)
    const p = (w.plugins ?? []).find((x) => {
      const c = chord(x.shortcut, w.preset)
      return c !== null && mine !== null && sameKeys(c, mine)
    })
    if (p) add({ tone: 'warn', title: `${name} is “${pluginLabel(p)}”’s`, text: 'The app’s own commands win, so that command would get no key.' })
  }
  return { block: false, takes: taken.length > 0, notes }
}

export function CommandKeyDialog({ row, rows, w, now, entryLabel, pluginLabel, onSave, onClose }: { row: TableRow; rows: readonly TableRow[]; w: Where; now: CommandKeys; entryLabel: (id: string) => string; pluginLabel: (p: { plugin: string; action: string }) => string; onSave: (keys: CommandKeys) => void; onClose: () => void }): ReactNode {
  const first = row.ids[0]!
  const usual = presetKey(first, w)
  // The scheme's key it lacks because another command was given it reads as none.
  const had = now[first] !== undefined ? now[first] : usual && holderOf(usual, w, row.ids) === null ? usual : null
  const [s, setS] = useState<Shortcut | null>(had)
  const changed = s === null || had === null ? s !== had : !sameKeys(s, had)
  const v = commandVerdict(row, s, w, rows, entryLabel, pluginLabel)
  const words = s && rowWords(row, show(s, w))
  return (
    <Dialog
      open
      onClose={onClose}
      title={row.label}
      width={480}
      foot={
        <>
          {usual ? (
            <button type="button" onClick={() => setS(usual)}>
              Default {rowWords(row, show(usual, { mac: w.mac, preset: 'cmd' }))}
            </button>
          ) : null}
          <button type="button" className="al-start" onClick={() => setS(null)}>
            No key
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-primary" disabled={!changed || v.block} onClick={() => onSave(withKey(row, s, w, now))}>
            {v.takes && changed ? 'Take it' : 'Save'}
          </button>
        </>
      }
    >
      <ShortcutField
        value={s}
        onChange={setS}
        where={w}
        verdict={changed ? v : { block: false, notes: [] }}
        label="Key"
        words={words}
        free={changed}
        clear={false}
        help={row.join === 'arrows' ? 'Hold the keys you want and press any arrow: all four change together.' : row.join === 'range' ? 'Hold the keys you want and press any number: 1 to 9 change together.' : 'Recorded by the key’s place on the keyboard, so it works with any layout.'}
      />
    </Dialog>
  )
}
