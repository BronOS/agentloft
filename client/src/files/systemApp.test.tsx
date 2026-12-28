// "System app" is offered only where it would open something: the daemon offers it to every window of the desktop app
// here, and an app older than the page has no way to do it (sdk/src/bridge.ts).

import type { FileInfo, FilesOpenersResult, FileTypes } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import Files from '../settings/Files.tsx'
import OpenWith from './OpenWith.tsx'

const app = vi.hoisted(() => ({ opens: null as null | (() => Promise<void>) }))
vi.mock('./system.ts', () => ({
  get openInSystem() {
    return app.opens
  },
  reveal: null,
  download: null,
  REVEAL: '',
}))
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})
afterEach(cleanup)

const EDITOR = { opener: { kind: 'plugin', plugin: 'agentloft.editor', opener: 'editor' } as const, title: 'Editor' }
const SYSTEM = { opener: { kind: 'system' } as const, title: 'System app' }
const FILE: FileInfo = { id: 3, project: 'p1', path: 'a.pdf', opener: { kind: 'card' }, preview: true, generation: 4 }
const OFFERS: FilesOpenersResult = { openers: [{ ...SYSTEM, kind: '.pdf' }], now: SYSTEM.opener, kind: '.pdf' }
const TYPES: FileTypes = { others: { kind: '*', now: EDITOR, place: 'tab', openers: [EDITOR] }, types: [], system: true }

it.each([
  ['an app that can', true],
  ['an older app', false],
])('%s', async (_, can) => {
  app.opens = can ? async () => {} : null
  renderInApp(
    <WinContext.Provider value={{ actions: {} } as unknown as Win}>
      <OpenWith f={FILE} held="tab" onClose={() => {}} />
      <Files />
    </WinContext.Provider>,
    { answer: (m) => (m === 'files.openers' ? OFFERS : TYPES) },
  )
  await act(async () => {})
  expect(screen.queryAllByRole('radio', { name: /^System app/ })).toHaveLength(can ? 1 : 0)
  const others = screen.getByRole('combobox', { name: 'Every other file opens with' })
  expect(within(others).queryAllByRole('option', { name: 'System app' })).toHaveLength(can ? 1 : 0)
})
