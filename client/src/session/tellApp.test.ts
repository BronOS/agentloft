// What a window elsewhere tells the app about its daemon.

import { PROTOCOL_VERSION } from '@agentloft/sdk/protocol.gen.ts'
import { expect, it } from 'vitest'
import type { View } from './session.ts'
import { reportOf } from './tellApp.ts'

const view = (status: string, model: object | null = null) => ({ status: { kind: status }, model }) as unknown as View
const device = (id: string, announced: boolean) => ({ id, name: `name ${id}`, announced })

it('says that it is away or not allowed, and nothing before it knows', () => {
  expect(reportOf(view('signedOut'), '')).toEqual({ kind: 'notAllowed' })
  expect(reportOf(view('reconnecting'), '')).toEqual({ kind: 'away' })
  expect(reportOf(view('stopped'), '')).toEqual({ kind: 'away' })
  expect(reportOf(view('connecting'), '')).toBeNull()
  expect(reportOf(view('live'), '')).toBeNull()
})

it('counts projects, and names the new clients but itself', () => {
  const model = {
    me: { kind: 'owner', device: 'me' },
    tabs: {},
    projects: [{ id: 'p1', open: true }, { id: 'p2', open: false }],
    access: { devices: [device('me', true), device('new', true), device('old', false)] },
  }
  expect(reportOf(view('live', model), 'studio')).toEqual({ kind: 'here', computer: 'studio', needs: 0, projects: 1, protocol: PROTOCOL_VERSION, newClients: [{ id: 'new', name: 'name new' }] })
})
