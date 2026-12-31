// The bridge a project window's page gets as `window.agentloft` (`sdk/src/bridge.ts`): fixed verbs, each a message to
// main, which answers only this window's own top frame at the daemon's origin. Nothing else of Electron or Node.

import { contextBridge, webUtils } from 'electron'
import { pathOf } from './paths.ts'
import { appWindow, call, sameOriginFrame } from './shared.ts'

contextBridge.exposeInMainWorld('agentloft', {
  ...appWindow,
  ticket: () => call('ticket'),
  confirmWiden: (what: unknown) => call('confirmWiden', what),
  seeUpdate: (stage: unknown) => call('seeUpdate', stage),
  confirmUpdates: (all: unknown) => call('confirmUpdates', all),
  approveUpdate: (one: unknown) => call('approveUpdate', one),
  loginItem: () => call('loginItem'),
  setLoginItem: (on: unknown) => call('setLoginItem', on),
  openInSystem: (project: unknown, path: unknown) => call('openInSystem', project, path, navigator.userActivation.isActive),
  reveal: (project: unknown, path: unknown) => call('reveal', project, path, navigator.userActivation.isActive),
  pathOf: (file: unknown) => (sameOriginFrame(window) ? '' : pathOf(file, (f) => webUtils.getPathForFile(f))),
  chooseFolder: (purpose: unknown) => call('chooseFolder', navigator.userActivation.isActive, purpose),
})
