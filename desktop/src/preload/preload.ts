// The bridge a project window's page gets as `window.agentloft` (`sdk/src/bridge.ts`): fixed verbs, each a message to
// main, which answers only this window's own top frame at the daemon's origin. Nothing else of Electron or Node.

import { contextBridge } from 'electron'
import { appWindow, call } from './shared.ts'

contextBridge.exposeInMainWorld('agentloft', {
  ...appWindow,
  ticket: () => call('ticket'),
  confirmWiden: (what: unknown) => call('confirmWiden', what),
  loginItem: () => call('loginItem'),
  setLoginItem: (on: unknown) => call('setLoginItem', on),
  openInSystem: (project: unknown, path: unknown) => call('openInSystem', project, path, navigator.userActivation.isActive),
  reveal: (project: unknown, path: unknown) => call('reveal', project, path, navigator.userActivation.isActive),
  chooseFolder: (purpose: unknown) => call('chooseFolder', navigator.userActivation.isActive, purpose),
})
