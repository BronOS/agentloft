import { COMMAND_IDS, isTerminalCommand, type CommandHandlers } from '@agentloft/sdk/commands.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handle, listen, setWhere, where } from './keys.ts'

afterEach(() => {
  document.body.replaceChildren()
})

function handlers(over: Partial<CommandHandlers> = {}): CommandHandlers {
  const all = Object.fromEntries(COMMAND_IDS.filter((id) => !isTerminalCommand(id)).map((id) => [id, vi.fn()]))
  return { ...(all as unknown as CommandHandlers), ...over }
}

function press(o: { isTrusted?: boolean; isComposing?: boolean; repeat?: boolean } = {}) {
  return { isTrusted: true, isComposing: false, repeat: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...o }
}

describe('the window listener', () => {
  it('runs a command once and keeps its key from everything below', () => {
    const h = handlers()
    const e = press()
    expect(handle(e, { kind: 'command', id: 'searchTabs' }, () => h, vi.fn())).toEqual({ kind: 'command', id: 'searchTabs' })
    expect(h.searchTabs).toHaveBeenCalledOnce()
    expect(e.preventDefault).toHaveBeenCalled()
    expect(e.stopPropagation).toHaveBeenCalled()
    // Held down: still kept from the program, run once only.
    const held = press({ repeat: true })
    handle(held, { kind: 'command', id: 'searchTabs' }, () => h, vi.fn())
    expect(h.searchTabs).toHaveBeenCalledOnce()
    expect(held.preventDefault).toHaveBeenCalled()
  })

  it('opens an entry by its shortcut', () => {
    const entry = vi.fn()
    handle(press(), { kind: 'entry', entry: 'lazygit' }, () => handlers(), entry)
    expect(entry).toHaveBeenCalledWith('lazygit')
  })

  it('runs a plugin’s command by the key the person gave it, and keeps that key from the program', () => {
    const plugin = vi.fn()
    const e = press()
    handle(e, { kind: 'plugin', plugin: 'dev.x.notes', action: 'new' }, () => handlers(), vi.fn(), plugin)
    expect(plugin).toHaveBeenCalledWith({ kind: 'plugin', plugin: 'dev.x.notes', action: 'new' })
    expect(e.preventDefault).toHaveBeenCalled()
    // Not from a script.
    handle(press({ isTrusted: false }), { kind: 'plugin', plugin: 'dev.x.notes', action: 'new' }, () => handlers(), vi.fn(), plugin)
    expect(plugin).toHaveBeenCalledOnce()
  })

  it('leaves a key alone that is not its here', () => {
    const h = handlers({ newTab: null })
    for (const [e, hit] of [
      // A guest has no New tab: the key goes on.
      [press(), { kind: 'command', id: 'newTab' }],
      // The terminal acts on its own keys.
      [press(), { kind: 'command', id: 'copy' }],
      // Not a person's key, or an IME's.
      [press({ isTrusted: false }), { kind: 'command', id: 'settings' }],
      [press({ isComposing: true }), { kind: 'command', id: 'settings' }],
      [press(), null],
    ] as const) {
      expect(handle(e, hit, () => h, vi.fn())).toBeNull()
      expect(e.preventDefault).not.toHaveBeenCalled()
    }
    expect(h.settings).not.toHaveBeenCalled()
  })

  it('an app dialog turns every command off, an overlay does not', () => {
    const h = handlers()
    const dialog = document.createElement('dialog')
    document.body.append(dialog)
    dialog.setAttribute('open', '')
    expect(handle(press(), { kind: 'command', id: 'settings' }, () => h, vi.fn())).toBeNull()
    dialog.setAttribute('data-overlay', '')
    expect(handle(press(), { kind: 'command', id: 'overlays' }, () => h, vi.fn())).not.toBeNull()
    expect(h.overlays).toHaveBeenCalledOnce()
  })

  it('a script’s key event opens nothing', () => {
    const h = handlers()
    const stop = listen(() => h, vi.fn())
    setWhere({ preset: 'ctrl', mac: false })
    dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'A', ctrlKey: true, shiftKey: true }))
    stop()
    expect(h.searchTabs).not.toHaveBeenCalled()
  })

  it('takes the settings as they change', () => {
    setWhere({ preset: 'ctrlShift', otherPreset: 'cmd' })
    expect(where().preset).toBe('ctrlShift')
    setWhere({ overlay: 'keys' })
    expect(where()).toMatchObject({ preset: 'ctrlShift', otherPreset: 'cmd', overlay: 'keys' })
  })
})
