// No router, state or component library: React itself, xterm.js and the SDK are all the client runs on. A new
// runtime dependency is a design decision, so it starts here.

import { expect, it } from 'vitest'
import pkg from '../package.json' with { type: 'json' }

const ALLOWED = ['@agentloft/sdk', '@xterm/addon-unicode11', '@xterm/addon-webgl', '@xterm/xterm', 'react', 'react-dom']

it('runtime dependencies are only the allowed ones', () => {
  expect(Object.keys(pkg.dependencies).toSorted()).toEqual(ALLOWED)
})

it('every runtime dependency is pinned exactly', () => {
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    expect(version, name).toMatch(/^(\d+\.\d+\.\d+|workspace:\*)$/)
  }
})
