// Settings › Keyboard › From plugins: the commands plugins put in the palette, and the key the person gave each. A
// plugin never brings a key of its own; core's keys and the New tab menu's entries win a clash.

import { COMMANDS } from '@agentloft/sdk/commands.ts'
import { conflicts, show, type Where } from '@agentloft/sdk/keymap.ts'
import type { ActionInfo, PluginInfo, PluginKey, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Dialog } from '../ui/dialog.tsx'
import { ShortcutField, type Note, type Verdict } from './ShortcutField.tsx'

/** A palette command of a plugin, once, as the daemon named it. */
export interface PluginCommand {
  plugin: string
  pluginName: string
  action: string
  label: string
}

export function paletteCommands(actions: readonly ActionInfo[], plugins: readonly PluginInfo[] | null): PluginCommand[] {
  const names = new Map((plugins ?? []).map((p) => [p.id, p.name]))
  const seen = new Set<string>()
  return actions.flatMap((a) => {
    const k = `${a.plugin}/${a.action}`
    if (a.place !== 'palette' || seen.has(k)) return []
    seen.add(k)
    return [{ plugin: a.plugin, pluginName: names.get(a.plugin) ?? a.plugin, action: a.action, label: a.label }]
  })
}

const sameKey = (a: Shortcut, b: Shortcut) => a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta

/** What a key means for a plugin's command: refused (Save off), or told. */
export function pluginVerdict(s: Shortcut | null, w: Where, self: { plugin: string; action: string }, keys: readonly PluginKey[], nameOf: (k: PluginKey) => string, entryLabel: (id: string) => string): Verdict {
  if (s === null) return { block: false, notes: [] }
  const k = show(s, w)
  const add = w.preset === 'cmd' ? '⌘, Ctrl or Alt' : 'Ctrl or Alt'
  if (s.meta && w.preset !== 'cmd') return { block: true, notes: [{ tone: 'error', title: `${w.mac ? '⌘' : 'Super'} is not an app key here`, text: `Use ${add}.` }] }
  const notes: Note[] = []
  let block = false
  for (const f of conflicts(s, w)) {
    const c = f.what
    if (f.on !== 'here') {
      if (c.kind === 'core' || c.kind === 'never') notes.push({ tone: 'info', title: w.mac ? 'On Linux and other computers' : 'On Macs', text: 'This key is core’s or the program’s there, so this command has no key there.' })
      continue
    }
    if (c.kind === 'never') {
      block = true
      notes.push({ tone: 'error', title: c.why === 'space' ? 'Space alone is never a shortcut' : c.why === 'bare' ? `${k} alone would stop you typing it` : `${k} always reaches the program`, text: c.why === 'signal' ? 'Pick another.' : `Add ${add}.` })
    } else if (c.kind === 'core') {
      block = true
      notes.push({ tone: 'error', title: `${k} is “${COMMANDS[c.id].label}”`, text: 'Core keys win. Pick another.' })
    } else if (c.kind === 'entry') {
      block = true
      notes.push({ tone: 'error', title: `${k} opens “${entryLabel(c.entry)}”`, text: 'The New tab menu’s keys win. Pick another.' })
    } else if (c.kind === 'program') {
      notes.push({ tone: 'warn', title: `Programs will no longer get ${k}`, text: `In a shell it ${c.does}. With this key it runs this command instead, in every tab.` })
    } else {
      notes.push({ tone: 'info', title: `A browser keeps ${k}`, text: 'It works in the desktop app. In a browser use the palette.' })
    }
  }
  const other = keys.find((x) => !(x.plugin === self.plugin && x.action === self.action) && sameKey(x.shortcut, s))
  if (other) {
    block = true
    notes.push({ tone: 'error', title: `${k} is “${nameOf(other)}”’s`, text: 'Two commands cannot share a key. Pick another, or remove it there first.' })
  }
  return { block, notes }
}

function KeyDialog({ cmd, w, keys, nameOf, entryLabel, onSave, onClose }: { cmd: PluginCommand; w: Where; keys: readonly PluginKey[]; nameOf: (k: PluginKey) => string; entryLabel: (id: string) => string; onSave: (s: Shortcut | null) => void; onClose: () => void }): ReactNode {
  const had = keys.find((k) => k.plugin === cmd.plugin && k.action === cmd.action)?.shortcut ?? null
  const [s, setS] = useState<Shortcut | null>(had)
  const v = pluginVerdict(s, w, cmd, keys, nameOf, entryLabel)
  const changed = s === null ? had !== null : had === null || !sameKey(s, had)
  return (
    <Dialog
      open
      onClose={onClose}
      title={`${cmd.pluginName} › ${cmd.label}`}
      width={460}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-primary" disabled={!changed || v.block} onClick={() => onSave(s)}>
            Save
          </button>
        </>
      }
    >
      <ShortcutField value={s} onChange={setS} where={w} verdict={v} label="Key" />
    </Dialog>
  )
}

/** The section: every palette command of a plugin, its key or none, and Add a key / Change. */
export function PluginKeysSection({ commands, keys, w, entryLabel, save, focus }: { commands: readonly PluginCommand[]; keys: readonly PluginKey[]; w: Where; entryLabel: (id: string) => string; save: (keys: PluginKey[]) => void; focus: boolean }): ReactNode {
  const [editing, setEditing] = useState<PluginCommand | null>(null)
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (focus) ref.current?.scrollIntoView({ block: 'start' })
  }, [focus])
  const nameOf = (k: PluginKey) => {
    const c = commands.find((x) => x.plugin === k.plugin && x.action === k.action)
    return c ? `${c.pluginName} › ${c.label}` : `${k.plugin} › ${k.action}`
  }
  return (
    <section ref={ref} className="al-set-group" id="kb-plugins" aria-label="From plugins">
      <div className="al-set-head">
        <div>
          <h2>From plugins</h2>
          <p>Commands plugins add to the palette. A plugin never brings a key of its own: give one here if you want it.</p>
        </div>
      </div>
      <div className="al-set-card">
        {commands.length === 0 ? <p className="kb-empty al-subtle">No plugin adds a command to the palette.</p> : null}
        {commands.map((c) => {
          const k = keys.find((x) => x.plugin === c.plugin && x.action === c.action)
          return (
            <div key={`${c.plugin}/${c.action}`} className="kb-row kb-plugin" data-find={`${c.pluginName} › ${c.label}`}>
              <span>
                <span className="al-subtle">{`${c.pluginName} › `}</span>
                {c.label}
              </span>
              {k ? (
                <span className="keys">
                  <kbd>{show(k.shortcut, w)}</kbd>
                </span>
              ) : (
                <span className="same">no key</span>
              )}
              <button type="button" className="al-small al-ghost" aria-label={`${k ? 'Change the key of' : 'Add a key to'} ${c.pluginName} › ${c.label}`} onClick={() => setEditing(c)}>
                {k ? 'Change' : 'Add a key'}
              </button>
            </div>
          )
        })}
      </div>
      {editing ? (
        <KeyDialog
          cmd={editing}
          w={w}
          keys={keys}
          nameOf={nameOf}
          entryLabel={entryLabel}
          onClose={() => setEditing(null)}
          onSave={(s) => {
            const rest = keys.filter((x) => !(x.plugin === editing.plugin && x.action === editing.action))
            save(s ? [...rest, { plugin: editing.plugin, action: editing.action, shortcut: s }] : rest)
            setEditing(null)
          }}
        />
      ) : null}
    </section>
  )
}
