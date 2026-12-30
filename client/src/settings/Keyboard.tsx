// Settings › Keyboard: this client's scheme, every app key with the browser's stand-in, the Ctrl keys a
// scheme takes from programs, the person's own key for any of them (CommandKey.tsx), the New tab menu's own shortcuts as they act on this computer, and the keys given to
// plugins' palette commands.

import type { EntryPlace, MenuEntry, Preset, Settings, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { PRESETS, type ClientSettings, type CommandKeys } from '@agentloft/sdk/client-settings.ts'
import { COMMANDS, type Command, type CommandId } from '@agentloft/sdk/commands.ts'
import { chord, conflicts, holderOf, keyOf, presetKey, show, TAKEN, type Where } from '@agentloft/sdk/keymap.ts'
import { useState, type ReactNode } from 'react'
import { useApp } from '../context.ts'
import { where as current } from '../keys.ts'
import { setOwn, useOwn } from '../own.ts'
import { navigate } from '../router.ts'
import { Notice } from '../ui/kit.tsx'
import './keyboard.css'
import { Group, Head, Row } from './parts.tsx'
import { CommandKeyDialog, rowWords, type TableRow } from './CommandKey.tsx'
import { paletteCommands, PluginKeysSection } from './PluginKeys.tsx'
import { Dialog } from '../ui/dialog.tsx'

export const SCHEMES: Record<Preset, { name: string; help: string }> = {
  cmd: { name: '⌘ keys', help: 'App keys use ⌘ (Super on Linux), so every Ctrl key stays with the program.' },
  ctrl: { name: 'Ctrl keys', help: 'App keys use Ctrl. Some Ctrl keys no longer reach the program (listed below).' },
  ctrlShift: { name: 'Ctrl+Shift keys', help: 'App keys use Ctrl+Shift, so every plain Ctrl key stays with the program.' },
}

export const PLACES: Record<EntryPlace, string> = {
  tab: 'Tab',
  split: 'Split beside',
  left: 'Left panel',
  bottom: 'Bottom panel',
  right: 'Right panel',
  overlay: 'Overlay',
}

const PROJECTS: CommandId[] = ['project1', 'project2', 'project3', 'project4', 'project5', 'project6', 'project7', 'project8', 'project9']
const ROWS: TableRow[] = [
  ...(['newTab', 'newTabMenu', 'closeTab', 'nextTab', 'previousTab', 'searchTabs'] as const).map((id) => one(id)),
  { label: 'Go to project 1 … 9', ids: PROJECTS, join: 'range' },
  one('splitRight'),
  one('splitDown'),
  { label: 'Focus the pane left, right, above or below', ids: ['focusLeft', 'focusRight', 'focusUp', 'focusDown'], join: 'arrows' },
  { label: 'Move the pane left, right, up or down in its split', ids: ['moveLeft', 'moveRight', 'moveUp', 'moveDown'], join: 'arrows' },
  one('leftPanel'),
  one('bottomPanel'),
  one('rightPanel'),
  one('overlays'),
  one('fileNotes'),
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

/** The keys of a row, as kbd text: one per command, or one for a range or the arrows. Null: none of them has one. */
function rowKeys(r: TableRow, w: Where): string[] | null {
  const keys = r.ids.flatMap((id) => keyOf(id, w) ?? [])
  if (!keys.length) return null
  // Of four arrows a browser may keep two.
  if (r.join === 'arrows' && keys.length < r.ids.length) return [keys[0]!.slice(0, -1) + keys.map((k) => k.at(-1)).join('')]
  return r.join ? [rowWords(r, keys[0]!)] : keys
}

/** What a row says of its keys: they are the person's own, or another command was given one of them. */
function rowNote(r: TableRow, w: Where, own: CommandKeys): string | undefined {
  const usual = r.ids.map((id) => presetKey(id, w))
  const words = (k: Shortcut) => show(k, { mac: w.mac, preset: 'cmd' })
  if (r.ids.some((id) => own[id] !== undefined)) return usual[0] ? `Yours. The default is ${rowWords(r, words(usual[0]))}` : 'Yours'
  const lost = usual.flatMap((k) => {
    const by = k && holderOf(k, w, r.ids)
    return k && by && own[by] ? [{ k, by }] : []
  })
  if (!lost.length) return r.note
  const label = ROWS.find((x) => x.ids.includes(lost[0]!.by))!.label
  return `“${label}” has ${lost.length === r.ids.length ? rowWords(r, words(lost[0]!.k)) : lost.map((x) => words(x.k)).join(', ')}`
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

/** This window's `Where`, with this client's scheme and the daemon's entries as they are now. The other kind of
 * computer's scheme is that client's own business: its default stands for it. */
export function whereFrom(s: Settings, own: Pick<ClientSettings, 'preset' | 'commandKeys'>, base: Where = current()): Where {
  return {
    ...base,
    preset: own.preset,
    otherPreset: base.mac ? PRESETS.other : PRESETS.mac,
    keys: own.commandKeys,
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

const choose = (preset: Preset) => setOwn({ preset })

export function Keyboard({ sub }: { sub?: string | undefined } = {}) {
  const { model } = useApp()
  const own = useOwn()
  const [editing, setEditing] = useState<TableRow | null>(null)
  const [resetting, setResetting] = useState(false)
  const s = model.settings
  if (!s) return null
  const w = whereFrom(s, own)
  const usual = w.mac ? PRESETS.mac : PRESETS.other
  const taken = takenWords(w.preset, w.mac)
  const mine = ROWS.filter((r) => r.ids.some((id) => own.commandKeys[id] !== undefined)).length
  const commands = paletteCommands(model.actions, model.plugins)
  const areas = [...new Set(ROWS.map((r) => COMMANDS[r.ids[0]!].area))]
  const browser = { ...w, desktop: false }
  const app = { ...w, desktop: true }
  const labelOf = (id: string) => s.newTabMenu.find((e) => e.id === id)?.label ?? id
  const withKeys = s.newTabMenu.filter((e) => e.shortcut)
  return (
    <>
      <Head title="Keyboard" sub="Every key here also has a button or a menu item. Change any of them to one of your own." />
      <Group title="Scheme" desc="A scheme is a whole set of keys. Your own keys stay when you change it.">
        <Row
          id="sch-here"
          label="Scheme"
          help={SCHEMES[w.preset].help}
        >
          <select id="sch-here" value={own.preset} onChange={(e) => choose(e.target.value as Preset)} style={{ minWidth: 250 }}>
            {(Object.keys(SCHEMES) as Preset[]).map((p) => (
              <option key={p} value={p}>
                {SCHEMES[p].name}
                {p === usual ? ' · default' : ''}
              </option>
            ))}
          </select>
        </Row>
        {mine ? (
          <Row label={mine === 1 ? '1 key is your own' : `${mine} keys are your own`}>
            <button type="button" onClick={() => setResetting(true)}>
              Reset all…
            </button>
          </Row>
        ) : null}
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
                <span />
              </div>
            ) : null}
            {ROWS.filter((r) => COMMANDS[r.ids[0]!].area === area).map((r) => (
              <TableLine
                key={r.label}
                label={r.label}
                note={rowNote(r, w, own.commandKeys)}
                keys={rowKeys(r, app)}
                browser={rowKeys(r, browser)}
                own={r.ids.some((id) => own.commandKeys[id] !== undefined)}
                action={
                  r.ids[0] === 'overlays' ? (
                    <button type="button" className="al-small al-ghost" aria-label="Open the New tab menu, where the overlays’ key is set" onClick={() => navigate({ page: 'settings', section: 'new-tab' })}>
                      Open
                    </button>
                  ) : (
                    <button type="button" className="al-small al-ghost" aria-label={`Change: ${r.label}`} onClick={() => setEditing(r)}>
                      Change
                    </button>
                  )
                }
              />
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
        commands={commands}
        keys={own.pluginKeys}
        w={w}
        entryLabel={labelOf}
        save={(pluginKeys) => setOwn({ pluginKeys })}
        focus={sub === 'plugins'}
      />
      {editing ? (
        <CommandKeyDialog
          row={editing}
          rows={ROWS}
          w={w}
          now={own.commandKeys}
          entryLabel={labelOf}
          pluginLabel={(p) => {
            const c = commands.find((x) => x.plugin === p.plugin && x.action === p.action)
            return c ? `${c.pluginName} › ${c.label}` : `${p.plugin} › ${p.action}`
          }}
          onSave={(commandKeys) => {
            setOwn({ commandKeys })
            setEditing(null)
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <Dialog
        open={resetting}
        onClose={() => setResetting(false)}
        title="Reset all keys?"
        width={420}
        foot={
          <>
            <button type="button" onClick={() => setResetting(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="al-primary"
              data-autofocus
              onClick={() => {
                setOwn({ commandKeys: {} })
                setResetting(false)
              }}
            >
              Reset all
            </button>
          </>
        }
      >
        The app’s commands go back to the scheme’s keys. The New tab menu’s and the plugins’ keys stay.
      </Dialog>
      <p className="kb-note">agentloft never uses a held Space, so dictation in Claude Code keeps working.</p>
    </>
  )
}

function TableLine({ label, note, keys, browser, own, action }: { label: string; note: string | undefined; keys: string[] | null; browser: string[] | null; own: boolean; action: ReactNode }) {
  const same = keys === null ? browser === null : browser !== null && keys.join() === browser.join()
  return (
    <div className={own ? 'kb-row own' : 'kb-row'} data-find={label}>
      <span>
        {label}
        {note ? <small>{note}</small> : null}
      </span>
      {keys ? <Keys keys={keys} /> : <span className="same">no key</span>}
      {same ? (
        <span className="same">{keys ? 'same' : ''}</span>
      ) : browser === null ? (
        <span className="same" title="A browser keeps this key, or its stand-in is another command’s: use the button.">
          button only
        </span>
      ) : (
        <Keys keys={browser} />
      )}
      {action}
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

