// Settings › Keyboard: the scheme for each kind of computer, every app key with the browser's stand-in, the Ctrl keys a
// scheme takes from programs, the New tab menu's own shortcuts as they act on this computer, and the keys given to
// plugins' palette commands.

import type { EntryPlace, MenuEntry, Preset, Settings } from '@agentloft/sdk/protocol.gen.ts'
import { COMMANDS, type Command, type CommandId } from '@agentloft/sdk/commands.ts'
import { chord, conflicts, keyOf, show, TAKEN, type Where } from '@agentloft/sdk/keymap.ts'
import type { ReactNode } from 'react'
import { useApp } from '../context.ts'
import { where as current } from '../keys.ts'
import { navigate } from '../router.ts'
import { Notice } from '../ui/kit.tsx'
import './keyboard.css'
import { Group, Head, Row, useSet } from './parts.tsx'
import { paletteCommands, PluginKeysSection } from './PluginKeys.tsx'

export const SCHEMES: Record<Preset, { name: string; help: string }> = {
  cmd: { name: '⌘ keys', help: 'App keys use ⌘ (Super on Linux), so every Ctrl key stays with the program.' },
  ctrl: { name: 'Ctrl keys', help: 'App keys use Ctrl. Some Ctrl keys no longer reach the program (listed below).' },
  ctrlShift: { name: 'Ctrl+Shift keys', help: 'App keys use Ctrl+Shift, so every plain Ctrl key stays with the program.' },
}
const DEFAULT: Record<'mac' | 'other', Preset> = { mac: 'cmd', other: 'ctrl' }

export const PLACES: Record<EntryPlace, string> = {
  tab: 'Tab',
  split: 'Split beside',
  left: 'Left panel',
  bottom: 'Bottom panel',
  right: 'Right panel',
  overlay: 'Overlay',
}

/** One row of the table: a command, or several shown as one ("Go to project 1 … 9", the four arrows). */
type TableRow = { label: string; note?: string; ids: CommandId[]; join?: 'range' | 'arrows' }

const PROJECTS: CommandId[] = ['project1', 'project2', 'project3', 'project4', 'project5', 'project6', 'project7', 'project8', 'project9']
const ROWS: TableRow[] = [
  ...(['newTab', 'newTabMenu', 'closeTab', 'nextTab', 'previousTab', 'searchTabs'] as const).map((id) => one(id)),
  { label: 'Go to project 1 … 9', ids: PROJECTS, join: 'range' },
  one('splitRight'),
  one('splitDown'),
  { label: 'Focus the pane left, right, above or below', ids: ['focusLeft', 'focusRight', 'focusUp', 'focusDown'], join: 'arrows' },
  one('leftPanel'),
  one('bottomPanel'),
  one('rightPanel'),
  one('overlays'),
  one('settings'),
  one('openProject'),
  one('palette'),
  one('copy'),
  one('paste'),
  one('clear'),
  one('pluginButtons'),
  { label: 'Text bigger, smaller, back to normal', ids: ['bigger', 'smaller', 'normal'] },
]

function one(id: CommandId): TableRow {
  const c: Command = COMMANDS[id]
  return c.note ? { label: c.label, note: c.note, ids: [id] } : { label: c.label, ids: [id] }
}

/** The keys of a row, as kbd text: one per command, or one for a range or the arrows. */
function rowKeys(r: TableRow, w: Where): string[] | null {
  const keys = r.ids.map((id) => keyOf(id, w))
  if (keys.some((k) => k === null)) return null
  const first = keys[0]!
  if (r.join === 'range') return [`${first}…9`]
  if (r.join === 'arrows') return [first.replace('←', '←→↑↓')]
  return keys as string[]
}

function Keys({ keys, lost }: { keys: string[]; lost?: boolean }) {
  return (
    <span className={lost ? 'keys lost' : 'keys'}>
      {keys.map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
    </span>
  )
}

/** The Ctrl keys a scheme takes from programs, in words: "Ctrl+T, Ctrl+W, …, Ctrl+1…9, …". */
export function takenWords(p: Preset, mac: boolean): string[] {
  const out: string[] = []
  for (const k of TAKEN[p]) {
    const digit = /^Ctrl\+Digit([1-9])$/.exec(k)
    if (digit) {
      if (digit[1] === '1') out.push(`${show(k, { mac, preset: p })}…9`)
      continue
    }
    out.push(show(k, { mac, preset: p }))
  }
  return out
}

/** This window's `Where`, with the presets and entries as the settings have them now. */
export function whereFrom(s: Settings, base: Where = current()): Where {
  return {
    ...base,
    preset: base.mac ? s.keyPreset.mac : s.keyPreset.other,
    otherPreset: base.mac ? s.keyPreset.other : s.keyPreset.mac,
    entries: s.newTabMenu.flatMap((e) => (e.shortcut ? [{ entry: e.id, shortcut: e.shortcut, scope: e.scope }] : [])),
    overlay: 'none',
  }
}

/** How an entry's shortcut acts on this computer: its keys here (`null`: none), and why it is lost or what it takes. */
export function entryKey(e: MenuEntry, w: Where, labelOf: (id: string) => string): { keys: string | null; lost: string | null; takes: string | null } {
  if (!e.shortcut) return { keys: null, lost: null, takes: null }
  const k = chord(e.shortcut, w.preset)
  const keys = show(e.shortcut, w)
  if (!k) return { keys, lost: `${keys} always goes to the program, so this entry has no key here.`, takes: null }
  const here = conflicts(e.shortcut, w, e.id).filter((f) => f.on === 'here')
  const order = w.entries.map((x) => x.entry)
  let lost: string | null = null
  let takes: string | null = null
  for (const { what } of here) {
    if (what.kind === 'core' && lost === null) lost = `${COMMANDS[what.id].label} already uses ${keys}.`
    if (what.kind === 'entry' && lost === null && order.indexOf(what.entry) < order.indexOf(e.id)) {
      lost = `“${labelOf(what.entry)}” already uses ${keys}.`
    }
    if (what.kind === 'program') takes = `Programs in the terminal no longer get ${keys} (in a shell it ${what.does}).`
  }
  return { keys, lost, takes }
}

export function Keyboard({ sub }: { sub?: string | undefined } = {}) {
  const { model } = useApp()
  const set = useSet()
  const s = model.settings
  if (!s) return null
  const w = whereFrom(s)
  // Stored per kind of computer (a Mac, or Linux and the rest), so a Mac and a Linux device never change each other's.
  const mine: 'mac' | 'other' = w.mac ? 'mac' : 'other'
  const choose = (p: Preset) => set({ key: 'keyPreset', value: { ...s.keyPreset, [mine]: p } })
  const taken = takenWords(w.preset, w.mac)
  const areas = [...new Set(ROWS.map((r) => COMMANDS[r.ids[0]!].area))]
  const browser = { ...w, desktop: false }
  const app = { ...w, desktop: true }
  const labelOf = (id: string) => s.newTabMenu.find((e) => e.id === id)?.label ?? id
  const withKeys = s.newTabMenu.filter((e) => e.shortcut)
  return (
    <>
      <Head title="Keyboard" sub="Every key here also has a button or a menu item: no chord is required to reach anything." />
      <Group title="Scheme" desc="A scheme is a whole set of keys.">
        <Row
          id="sch-here"
          label="Scheme on this computer"
          help={`${SCHEMES[w.preset].help} ${w.mac ? 'Every Mac you use' : 'Every Linux or Windows computer you use'} shares it; ${w.mac ? 'Linux and Windows keep their own' : 'Macs keep their own'}.`}
        >
          <select id="sch-here" value={s.keyPreset[mine]} onChange={(e) => choose(e.target.value as Preset)} style={{ minWidth: 250 }}>
            {(Object.keys(SCHEMES) as Preset[]).map((p) => (
              <option key={p} value={p}>
                {SCHEMES[p].name}
                {p === DEFAULT[mine] ? ' · default' : ''}
              </option>
            ))}
          </select>
        </Row>
        {taken.length ? (
          <div style={{ padding: '0 14px 14px' }}>
            <Notice
              tone="warn"
              title={`This scheme takes ${taken.length} Ctrl keys from programs`}
              actions={[{ label: 'Use Ctrl+Shift', onClick: () => choose('ctrlShift') }]}
            >
              {taken.join(', ')} go to agentloft, not to the program in the terminal (for example, Ctrl+W no longer deletes a word
              in the shell). Ctrl+C, Ctrl+D and Ctrl+Z always reach the program. “Ctrl+Shift” takes none.
            </Notice>
          </div>
        ) : null}
      </Group>
      <div style={{ margin: '-8px 0 26px' }}>
        <Notice tone="info" title="In a browser, some keys stay with the browser">
          Browsers never pass {w.mac ? '⌘T, ⌘W, ⌘N' : 'Ctrl+T, Ctrl+W, Ctrl+N'} or Ctrl+Tab to a page. In a browser agentloft uses
          the keys under “In a browser” instead; the desktop app takes both. Next and previous tab are Ctrl+Shift+] and
          Ctrl+Shift+[ there.
        </Notice>
      </div>
      {areas.map((area, i) => (
        <section key={area} className="al-set-group" aria-label={area}>
          <div className="al-set-head">
            <div>
              <h2>{area}</h2>
            </div>
          </div>
          <div className="al-set-card">
            {i === 0 ? (
              <div className="kb-row kb-head" aria-hidden="true">
                <span />
                <span>Key</span>
                <span>In a browser</span>
              </div>
            ) : null}
            {ROWS.filter((r) => COMMANDS[r.ids[0]!].area === area).map((r) => (
              <TableLine key={r.label} label={r.label} note={r.note} keys={rowKeys(r, app)} browser={rowKeys(r, browser)} />
            ))}
          </div>
        </section>
      ))}
      <section className="al-set-group" aria-label="From the New tab menu">
        <div className="al-set-head">
          <div>
            <h2>From the New tab menu</h2>
            <p>An entry’s own shortcut is set in its dialog. Core keys win a conflict.</p>
          </div>
          <button type="button" className="al-small" onClick={() => navigate({ page: 'settings', section: 'new-tab' })}>
            New tab menu
          </button>
        </div>
        <div className="al-set-card">
          {withKeys.length === 0 ? <p className="kb-empty al-subtle">No entry has a shortcut of its own.</p> : null}
          {withKeys.map((e) => {
            const k = entryKey(e, w, labelOf)
            return (
              <div key={e.id} className="kb-row kb-entry" data-entry={e.id}>
                <span>
                  {e.label}
                  <small>{PLACES[e.place]}</small>
                  {k.lost || k.takes ? <small className="why">{k.lost ?? k.takes}</small> : null}
                </span>
                {k.keys ? <Keys keys={[k.keys]} lost={k.lost !== null} /> : <span />}
                <span className="conf">
                  {k.lost ? <Chip tone="warn">Not used here</Chip> : k.takes ? <Chip tone="warn">Programs lose it</Chip> : null}
                </span>
              </div>
            )
          })}
        </div>
      </section>
      <PluginKeysSection
        commands={paletteCommands(model.actions, model.plugins)}
        keys={s.pluginKeys}
        w={w}
        entryLabel={labelOf}
        save={(keys) => set({ key: 'pluginKeys', value: keys })}
        focus={sub === 'plugins'}
      />
      <p className="kb-note">agentloft never uses a held Space, so dictation in Claude Code keeps working.</p>
    </>
  )
}

function TableLine({ label, note, keys, browser }: { label: string; note: string | undefined; keys: string[] | null; browser: string[] | null }) {
  const same = keys === null ? browser === null : browser !== null && keys.join() === browser.join()
  return (
    <div className="kb-row" data-find={label}>
      <span>
        {label}
        {note ? <small>{note}</small> : null}
      </span>
      {keys ? <Keys keys={keys} /> : <span className="same">none</span>}
      {same ? (
        <span className="same">same</span>
      ) : browser === null ? (
        <span className="same" title="Its Alt stand-in is another command’s key, so in a browser it has none: use the button.">
          button only
        </span>
      ) : (
        <Keys keys={browser} />
      )}
    </div>
  )
}

function Chip({ tone, children }: { tone: 'warn'; children: ReactNode }) {
  return (
    <span className="al-chip" data-tone={tone}>
      {children}
    </span>
  )
}

