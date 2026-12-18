// The page module, served at `/sdk/<major>/view.js`: `import { view } from "/sdk/1/view.js"`. A page gets the newest
// release of the major it declares, so import by the major, never by an exact version.

import { createView, type KeyEventLike, type PortLike } from './channel.ts'
import type { KeyLike } from './keys.ts'
import type { View } from './types.ts'

export { AgentloftError } from '../../src/plugin/errors.ts'
export type { AgentloftErrorInit, ErrorCode } from '../../src/plugin/errors.ts'
export type * from './types.ts'

export const view: View = createView({
  hash: location.hash,
  parent: window.parent,
  root: document.documentElement,
  fetch: (url, init) => fetch(url, init),
  onWindowMessage: (listener) =>
    window.addEventListener('message', (e) =>
      listener({ source: e.source, data: e.data as unknown, ports: e.ports as readonly PortLike[] }),
    ),
  onKeyDown: (listener) =>
    window.addEventListener('keydown', (e) => listener(e as KeyLike & KeyEventLike), { capture: true }),
})
