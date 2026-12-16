import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Finder } from './dialogs.tsx'

afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const projects = [{ id: 'p1', name: 'harbor', color: 'blue' as const, open: false, folder: null }]
const tabs: TabInfo[] = [
  { terminal: 3, project: 'p1', title: 'server', kind: 'command', argv: null, run: 1, state: { kind: 'running' } },
]

describe('Search tabs', () => {
  it("a guest finds the shared tabs even when the host closed the project on the host's side", () => {
    renderInApp(<Finder open onClose={() => {}} onPick={() => {}} />, { guest: true, projects, tabs })
    expect(screen.getByRole('option', { name: /server/ })).toBeTruthy()
  })
  it('the owner does not see a closed project’s tabs there', () => {
    renderInApp(<Finder open onClose={() => {}} onPick={() => {}} />, { projects, tabs })
    expect(screen.queryByRole('option', { name: /server/ })).toBeNull()
  })
})
