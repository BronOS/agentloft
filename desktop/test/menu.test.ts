import { test } from 'node:test'
import assert from 'node:assert/strict'
import { template } from '../src/main/menu.ts'
import type { MenuItemConstructorOptions } from 'electron'

test('page commands show their key but never take it', () => {
  const sent: string[] = []
  const t = template({ preset: 'cmd', otherPreset: 'ctrl', projects: [{ id: 'p1', name: 'api' }], command: (id) => void sent.push(id), openProject: () => {}, quit: () => {} })
  const items: MenuItemConstructorOptions[] = t.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []))
  const withKey = items.filter((i) => i.accelerator && i.label !== 'Quit agentloft')
  assert.ok(withKey.length > 5)
  for (const i of withKey) assert.equal(i.registerAccelerator, false, i.label)
  const split = items.find((i) => i.label === 'Split right')!
  assert.equal(split.accelerator, 'Shift+Command+D')
  split.click!({} as never, undefined, {} as never)
  assert.deepEqual(sent, ['splitRight'])
  assert.ok(items.some((i) => i.label === 'api'), 'the Window menu lists the projects')
})
