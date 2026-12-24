// The bridge a project window's page gets as `window.agentloft` (`sdk/src/bridge.ts`): fixed verbs, each a message to
// main, which answers only this window's own top frame at the daemon's origin. Nothing else of Electron or Node.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { mainError } from './errors.ts'

/** Whether some frame inside the page, at any depth, shares the page's origin. Such a frame reaches this bridge as
 * `parent.agentloft` or `top.agentloft`, and main sees the call come from the top frame, so the bridge answers
 * nothing while one exists. A sandboxed frame (without `allow-same-origin`) or one on another origin is no such frame:
 * its document is closed to this page. (An inline `srcdoc` frame loads without a navigation main could refuse.) */
export function sameOriginFrame(w: Window): boolean {
  for (let i = 0; i < w.frames.length; i++) {
    const f = w.frames[i]!
    try {
      if (f.document) return true
    } catch {
      // Closed to this page: fine, but a frame inside it may still share the page's origin.
    }
    if (sameOriginFrame(f)) return true
  }
  return false
}

const call = (verb: string, ...args: unknown[]) =>
  sameOriginFrame(window)
    ? Promise.reject(new Error('the bridge answers nothing while a frame shares the page'))
    : ipcRenderer.invoke(`agentloft:${verb}`, ...args).catch((e: unknown) => Promise.reject(mainError(e)))

function listen<T>(channel: string) {
  return (cb: (value: T) => void): (() => void) => {
    if (sameOriginFrame(window)) throw new Error('the bridge answers nothing while a frame shares the page')
    const handler = (_e: IpcRendererEvent, value: T) => cb(value)
    ipcRenderer.on(channel, handler)
    return () => void ipcRenderer.removeListener(channel, handler)
  }
}

contextBridge.exposeInMainWorld('agentloft', {
  platform: process.platform === 'darwin' ? 'mac' : 'linux',
  ticket: () => call('ticket'),
  confirmWiden: (what: unknown) => call('confirmWiden', what),
  // Whether this comes from a click or a key: main opens no window for a script on its own.
  openProject: (id: unknown, terminal?: unknown) => call('openProject', id, navigator.userActivation.isActive, terminal ?? null),
  openWindow: (id: unknown) => call('openWindow', id, navigator.userActivation.isActive),
  // Only during a click or a key press: a script cannot open links by itself.
  openLink: (url: unknown) =>
    navigator.userActivation.isActive ? call('openLink', url) : Promise.reject(new Error('a link opens only on a click')),
  windows: () => call('windows'),
  onWindows: listen('agentloft:windows'),
  onShow: listen('agentloft:show'),
  onProjectClosed: listen('agentloft:projectClosed'),
  quit: () => call('quit'),
  onCommand: listen('agentloft:command'),
  loginItem: () => call('loginItem'),
  setLoginItem: (on: unknown) => call('setLoginItem', on),
  chooseFolder: (purpose: unknown) => call('chooseFolder', navigator.userActivation.isActive, purpose),
  lastPress: () => call('lastPress'),
  fullScreen: () => call('fullScreen'),
  onFullScreen: listen('agentloft:fullScreen'),
  clientSettings: () => call('clientSettings'),
  setClientSettings: (change: unknown) => call('setClientSettings', change),
  onClientSettings: listen('agentloft:clientSettings'),
})
