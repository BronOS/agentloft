// What both preloads of a project window share: how a page's call reaches main, and the part of the bridge every window
// of the app gets, whichever computer its daemon is on.

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { mainError } from './errors.ts'
import { untilHeard } from './tell.ts'

/** Whether some frame inside the page, at any depth, shares the page's origin. Such a frame reaches this bridge as
 * `parent.agentloft` or `top.agentloft`, and main sees the call come from the top frame, so the bridge answers
 * nothing while one exists. A sandboxed frame (without `allow-same-origin`) or one on another origin is no such frame:
 * its document is closed to this page. `emptyFrames`: the daemon's own `/page-frame`, which has no script and holds a
 * page of the Browser, is not counted (a window on another computer has no `<webview>`); what is in it is. (An inline `srcdoc` frame loads without a navigation main could refuse.) */
export function sameOriginFrame(w: Window, emptyFrames = false): boolean {
  for (let i = 0; i < w.frames.length; i++) {
    const f = w.frames[i]!
    try {
      if (f.document && !(emptyFrames && f.location.pathname === '/page-frame')) return true
    } catch {
      // Closed to this page: fine, but a frame inside it may still share the page's origin.
    }
    if (sameOriginFrame(f, emptyFrames)) return true
  }
  return false
}

/** This build of the preload is for a window on another computer's daemon (build.mjs). */
declare const REMOTE: boolean

export const call = (verb: string, ...args: unknown[]) =>
  sameOriginFrame(window, REMOTE)
    ? Promise.reject(new Error('the bridge answers nothing while a frame shares the page'))
    : ipcRenderer.invoke(`agentloft:${verb}`, ...args).catch((e: unknown) => Promise.reject(mainError(e)))

export function listen<T>(channel: string) {
  return (cb: (value: T) => void): (() => void) => {
    if (sameOriginFrame(window, REMOTE)) throw new Error('the bridge answers nothing while a frame shares the page')
    const handler = (_e: IpcRendererEvent, value: T) => cb(value)
    ipcRenderer.on(channel, handler)
    return () => void ipcRenderer.removeListener(channel, handler)
  }
}

/** What every window of the app gets. */
export const appWindow = {
  platform: process.platform === 'darwin' ? 'mac' : 'linux',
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
  quit: () => call('quit', navigator.userActivation.isActive),
  onCommand: listen('agentloft:command'),
  onSwitchUp: listen('agentloft:switchUp'),
  lastPress: () => call('lastPress'),
  fullScreen: () => call('fullScreen'),
  onFullScreen: listen('agentloft:fullScreen'),
  clientSettings: () => call('clientSettings'),
  setClientSettings: (change: unknown) => call('setClientSettings', change, navigator.userActivation.isActive),
  onClientSettings: listen('agentloft:clientSettings'),
  daemons: () => call('daemons'),
  onDaemons: listen('agentloft:daemons'),
  openDaemon: (id: unknown) => call('openDaemon', id, navigator.userActivation.isActive),
  forgetDaemon: (id: unknown) => call('forgetDaemon', id, navigator.userActivation.isActive),
  updateDaemon: (id: unknown) => call('updateDaemon', id, navigator.userActivation.isActive),
  appPage: (page: unknown) => call('appPage', page, navigator.userActivation.isActive),
  onLeaving: (save: (drafts: boolean) => Promise<unknown>) => {
    // An older page says nothing of an only copy.
    const saved = (only: unknown) => void call('textSaved', only === true).catch(() => {})
    const off = listen<unknown>('agentloft:leaving')((drafts) => void save(drafts === true).then(saved, () => saved(true)))
    // Main answers nothing while it has no daemon: it hears it once it has one again.
    const stop = untilHeard(() => call('savesText'))
    return () => {
      stop()
      off()
    }
  },
}
