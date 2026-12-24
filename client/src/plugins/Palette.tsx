// The command palette (⇧⌘P): every command the window has now, then the commands plugins put in the palette, each
// named "Plugin › command". A plugin's command has no key until the person gives it one in Settings › Keyboard; the
// selected row says so. Built on the tab finder's pattern: the field keeps the focus, the list is its popup.

import { COMMAND_IDS, COMMANDS, isTerminalCommand, type CommandHandlers } from '@agentloft/sdk/commands.ts'
import { keyOf, show } from '@agentloft/sdk/keymap.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type ReactNode } from 'react'
import { where } from '../keys.ts'
import { own } from '../own.ts'
import { navigate } from '../router.ts'
import { Dialog } from '../ui/dialog.tsx'
import type { IconName } from '../ui/icons.ts'
import { Icon } from '../ui/kit.tsx'
import type { Model } from '../session/model.ts'
import { actionHook, paletteActions, type Shown } from './actions.ts'
import './plugins.css'

/** One row: agentloft's own command, or a plugin's. */
export interface PaletteRow {
  id: string
  label: string
  /** The key as the device writes it; null: none. */
  key: string | null
  run: () => void
  /** A plugin's command: its name and icon, and why it cannot run now ("stopped"). */
  plugin?: { name: string; icon?: IconName | undefined; off?: string | undefined }
}

/** The window's own commands that act now: those with a handler, in the table's order. */
export function coreRows(handlers: CommandHandlers): PaletteRow[] {
  return COMMAND_IDS.flatMap((id) => {
    if (isTerminalCommand(id) || id === 'palette') return []
    const run = handlers[id]
    return run ? [{ id, label: COMMANDS[id].label, key: keyOf(id, where()), run }] : []
  })
}

/** The plugins' palette actions, after the window's own: "Plugin › label", with the key the person gave it. */
export function pluginRows(model: Pick<Model, 'actions' | 'plugins'>, project: ProjectId | null, selected: number | null, press: (s: Shown) => void): PaletteRow[] {
  if (project === null) return []
  const keys = own().pluginKeys
  return paletteActions(model.actions, model.plugins, project, selected).map((s) => {
    const bound = keys.find((k) => k.plugin === s.plugin && k.action === s.action)
    const off = s.busy ? 'busy' : s.disabled ? 'not now' : undefined
    return {
      id: `plugin:${actionHook(s)}`,
      label: s.label,
      key: bound ? show(bound.shortcut, where()) : null,
      // A busy or disabled action is listed, marked, and not pressed.
      run: off ? () => {} : () => press(s),
      plugin: { name: s.pluginName, icon: s.icon, off },
    }
  })
}

/** The rows a query keeps: every word of it in the row's words, the plugin's name included. */
export function matchRows(rows: readonly PaletteRow[], query: string): PaletteRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter((r) => {
    const text = `${r.plugin ? `${r.plugin.name} ` : ''}${r.label}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
}

export function Palette({ open, onClose, rows }: { open: boolean; onClose: () => void; rows: readonly PaletteRow[] }): ReactNode {
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const listId = useId()
  const hits = matchRows(rows, query)
  const index = Math.max(0, Math.min(at, hits.length - 1))
  const close = () => {
    setQuery('')
    setAt(0)
    onClose()
  }
  const run = (r: PaletteRow | undefined) => {
    if (!r) return
    close()
    r.run()
  }
  const firstPlugin = hits.findIndex((r) => r.plugin)
  return (
    <Dialog open={open} onClose={close} title="Command palette" width={560}>
      <div className="finder palette">
        <input
          type="search"
          aria-label="Command"
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={hits[index] ? `${listId}-${index}` : undefined}
          placeholder="Type a command"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setAt(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              if (hits.length) setAt((index + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              run(hits[index])
            }
          }}
        />
        {hits.length === 0 ? <p className="none">No command matches.</p> : null}
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role */}
        <ul id={listId} role="listbox" aria-label="Commands">
          {hits.map((r, i) => (
            <li key={r.id} role="presentation">
              {i === 0 && !r.plugin ? <div className="cap">agentloft</div> : null}
              {i === firstPlugin ? <div className="cap">From plugins</div> : null}
              <div className="row">
                <button
                  type="button"
                  id={`${listId}-${i}`}
                  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an <option> lives only in a <select>
                  role="option"
                  aria-selected={i === index}
                  tabIndex={-1}
                  onClick={() => run(r)}
                  onPointerMove={() => i !== index && setAt(i)}
                >
                  {r.plugin?.icon ? <Icon name={r.plugin.icon} /> : null}
                  <span className="nm">
                    {r.plugin ? <span className="pn">{r.plugin.name} › </span> : null}
                    {r.label}
                  </span>
                  {r.plugin?.off ? <span className="al-chip">{r.plugin.off}</span> : null}
                  {r.key ? <kbd>{r.key}</kbd> : null}
                </button>
                {r.plugin && !r.key && i === index ? (
                  <button
                    type="button"
                    className="al-ghost al-small setk"
                    tabIndex={-1}
                    onClick={() => {
                      close()
                      navigate({ page: 'settings', section: 'keyboard', sub: 'plugins' })
                    }}
                  >
                    Add a key
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
        <p className="foot">
          <kbd>↑</kbd>
          <kbd>↓</kbd> move <kbd>↵</kbd> run <span>Plugin commands get a key in Settings › Keyboard</span>
        </p>
      </div>
    </Dialog>
  )
}
