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
  daemons: () => ipcRenderer.invoke('agentloft-first-run:daemons'),
  openDaemon: (id: unknown) => ipcRenderer.invoke('agentloft-first-run:openDaemon', id, navigator.userActivation.isActive),
  forgetDaemon: (id: unknown) => ipcRenderer.invoke('agentloft-first-run:forgetDaemon', id, navigator.userActivation.isActive),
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
