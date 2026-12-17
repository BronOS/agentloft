// All the first-run page gets, as `window.agentloftFirstRun`: start agentloft one of two ways, and hear how it goes;
// `throwaway` says main was started on a throwaway data folder, which gets no login item.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

contextBridge.exposeInMainWorld('agentloftFirstRun', {
  platform: process.platform === 'darwin' ? 'mac' : 'linux',
  throwaway: process.argv.includes('--agentloft-throwaway'),
  start: (how: unknown) => ipcRenderer.invoke('agentloft-first-run:start', how),
  onProgress: (cb: (p: unknown) => void) => {
    const handler = (_e: IpcRendererEvent, p: unknown) => cb(p)
    ipcRenderer.on('agentloft-first-run:progress', handler)
    return () => void ipcRenderer.removeListener('agentloft-first-run:progress', handler)
  },
})
