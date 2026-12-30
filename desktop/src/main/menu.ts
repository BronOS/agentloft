// The macOS menu, from the command table (`sdk/src/commands.ts`): App, Edit (the system's roles, for text fields),
// View, Window with the open projects. A page command's item shows its key but does not take it
// (`registerAccelerator: false`): the page's own key handling acts on the key, so a key and a click each reach the
// page once. Linux has no menu bar (a hidden one would take Alt).

import type { MenuItemConstructorOptions } from 'electron'
import { COMMANDS, isTerminalCommand, type CommandId } from '@agentloft/sdk/commands.ts'
import { accelerator, type Where } from '@agentloft/sdk/keymap.ts'
import type { CommandKeys } from '@agentloft/sdk/client-settings.ts'
import type { Preset } from '@agentloft/sdk/protocol.gen.ts'

export interface MenuDeps {
  preset: Preset
  otherPreset: Preset
  /** The person's own keys for commands. */
  keys?: CommandKeys
  projects: { id: string; name: string }[]
  command(id: CommandId): void
  openProject(id: string): void
  quit(): void
}

const VIEW: CommandId[] = ['newTab', 'newTabMenu', 'closeTab', 'nextTab', 'previousTab', 'searchTabs', 'splitRight', 'splitDown', 'bottomPanel', 'rightPanel', 'overlays']

export function template(d: MenuDeps): MenuItemConstructorOptions[] {
  const w: Where = { mac: true, desktop: true, preset: d.preset, otherPreset: d.otherPreset, entries: [], overlay: 'none', ...(d.keys ? { keys: d.keys } : {}) }
  const item = (id: CommandId): MenuItemConstructorOptions => {
    const key = accelerator(id, w)
    return {
      label: COMMANDS[id].label,
      ...(key ? { accelerator: key, registerAccelerator: false } : {}),
      click: () => d.command(id),
    }
  }
  return [
    {
      label: 'agentloft',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        item('settings'),
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit agentloft', accelerator: 'Command+Q', click: () => d.quit() },
      ],
    },
    { role: 'editMenu' },
    // The focused terminal's own commands (copy, paste, text size) stay with its keys: a click has no terminal.
    { label: 'View', submenu: VIEW.filter((id) => !isTerminalCommand(id)).map(item) },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        item('openProject'),
        ...d.projects.map((p) => ({ label: p.name, click: () => d.openProject(p.id) })),
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]
}
