// The bridge a project window's page gets as `window.agentloft` (`sdk/src/bridge.ts`): fixed verbs, each a message to
// main, which answers only this window's own top frame at the daemon's origin. Nothing else of Electron or Node.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

const call = (verb: string, ...args: unknown[]) => ipcRenderer.invoke(`agentloft:${verb}`, ...args)

function listen<T>(channel: string) {
  return (cb: (value: T) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, value: T) => cb(value)
    ipcRenderer.on(channel, handler)
    return () => void ipcRenderer.removeListener(channel, handler)
  }
}

contextBridge.exposeInMainWorld('agentloft', {
  platform: process.platform === 'darwin' ? 'mac' : 'linux',
  ticket: () => call('ticket'),
  confirmWiden: (what: unknown) => call('confirmWiden', what),
  openProject: (id: unknown) => call('openProject', id),
  windows: () => call('windows'),
  onWindows: listen('agentloft:windows'),
  quit: () => call('quit'),
  onCommand: listen('agentloft:command'),
  loginItem: () => call('loginItem'),
  setLoginItem: (on: unknown) => call('setLoginItem', on),
})
