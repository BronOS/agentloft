// The macOS menu, from the command table (`sdk/src/commands.ts`): App, Edit (the system's roles, for text fields),
// View, Window with the open projects. A page command's item shows its key but does not take it
// (`registerAccelerator: false`): the page's own key handling acts on the key, so a key and a click each reach the
// page once. Linux has no menu bar (a hidden one would take Alt).

import type { MenuItemConstructorOptions } from 'electron'
import { COMMANDS, type CommandId } from '@agentloft/sdk/commands.ts'
import { accelerator, type Where } from '@agentloft/sdk/keymap.ts'
import type { Preset } from '@agentloft/sdk/protocol.gen.ts'

export interface MenuDeps {
  preset: Preset
  otherPreset: Preset
  projects: { id: string; name: string }[]
  command(id: CommandId): void
  openProject(id: string): void
  quit(): void
}

const VIEW: CommandId[] = ['newTab', 'newTabMenu', 'closeTab', 'nextTab', 'previousTab', 'searchTabs', 'splitRight', 'splitDown', 'bottomPanel', 'rightPanel', 'overlays']
const TEXT: CommandId[] = ['bigger', 'smaller', 'normal', 'clear']

export function template(d: MenuDeps): MenuItemConstructorOptions[] {
  const w: Where = { mac: true, desktop: true, preset: d.preset, otherPreset: d.otherPreset, entries: [], overlay: 'none' }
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
    { label: 'View', submenu: [...VIEW.map(item), { type: 'separator' }, ...TEXT.map(item)] },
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
