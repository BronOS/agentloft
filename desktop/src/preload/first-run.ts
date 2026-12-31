// All the app's own page gets, as `window.agentloftFirstRun`: start agentloft one of two ways, and hear how it goes;
// connect to another computer's daemon with a link, and the list of daemons;
// `throwaway` says main was started on a throwaway data folder, which gets no login item.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

contextBridge.exposeInMainWorld('agentloftFirstRun', {
  platform: process.platform === 'darwin' ? 'mac' : 'linux',
  throwaway: process.argv.includes('--agentloft-throwaway'),
  start: (how: unknown) => ipcRenderer.invoke('agentloft-first-run:start', how),
  /** Connects with a one-time link: null once its window is open, else what went wrong. */
  connect: (link: unknown) => ipcRenderer.invoke('agentloft-first-run:connect', link),
  /** The same over SSH: null, or `{ text, command?, field?, cancelled? }`. */
  connectSsh: (form: unknown) => ipcRenderer.invoke('agentloft-first-run:connectSsh', form),
  /** The server a window asked to connect again, and doing so. */
  reconnecting: () => ipcRenderer.invoke('agentloft-first-run:reconnecting'),
  reconnect: () => ipcRenderer.invoke('agentloft-first-run:reconnect'),
  /** The server the page was opened to update, by its name; and doing so, once the person says yes. */
  updating: () => ipcRenderer.invoke('agentloft-first-run:updating'),
  update: () => ipcRenderer.invoke('agentloft-first-run:update'),
  cancelConnect: () => ipcRenderer.invoke('agentloft-first-run:cancelConnect'),
  /** What `ssh` asks meanwhile: `{ id, q, again }`, or null once it no longer waits. */
  onQuestion: (cb: (q: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, q: unknown) => cb(q)
    ipcRenderer.on('agentloft-first-run:question', handler)
    return () => void ipcRenderer.removeListener('agentloft-first-run:question', handler)
  },
  /** How an install on a server goes (`Progress` in main/installing.ts). */
  onInstalling: (cb: (p: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, p: unknown) => cb(p)
    ipcRenderer.on('agentloft-first-run:installing', handler)
    return () => void ipcRenderer.removeListener('agentloft-first-run:installing', handler)
  },
  answer: (id: unknown, value: unknown) => ipcRenderer.invoke('agentloft-first-run:answer', id, value),
  /** The keys in `~/.ssh`, and the system's dialog for any other file. */
  keys: () => ipcRenderer.invoke('agentloft-first-run:keys'),
  chooseKey: () => ipcRenderer.invoke('agentloft-first-run:chooseKey'),
  daemons: () => ipcRenderer.invoke('agentloft-first-run:daemons'),
  openDaemon: (id: unknown) => ipcRenderer.invoke('agentloft-first-run:openDaemon', id, navigator.userActivation.isActive),
  forgetDaemon: (id: unknown) => ipcRenderer.invoke('agentloft-first-run:forgetDaemon', id, navigator.userActivation.isActive),
  updateDaemon: (id: unknown) => ipcRenderer.invoke('agentloft-first-run:updateDaemon', id, navigator.userActivation.isActive),
  close: () => ipcRenderer.invoke('agentloft-first-run:close'),
  onDaemons: (cb: (rows: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, rows: unknown) => cb(rows)
    ipcRenderer.on('agentloft-first-run:daemons', handler)
    return () => void ipcRenderer.removeListener('agentloft-first-run:daemons', handler)
  },
  onProgress: (cb: (p: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, p: unknown) => cb(p)
    ipcRenderer.on('agentloft-first-run:progress', handler)
    return () => void ipcRenderer.removeListener('agentloft-first-run:progress', handler)
  },
})
