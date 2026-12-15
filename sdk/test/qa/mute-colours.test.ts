// Clients never answer terminal queries. xterm.js's browser build answers every OSC 4/10/11/12 query part (headless
// never answers colours, so a headless test cannot see it); muting must therefore swallow any such sequence that
// holds a query, including a set and a query in one sequence. Seen in the desktop app: `OSC 10;red;?` and `OSC 4;1;?`
// came back as input.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { muteQueries, type QueryParser } from '../../src/mute-queries.ts'

function fakeParser() {
  const osc = new Map<number, ((data: string) => boolean | Promise<boolean>)[]>()
  const parser: QueryParser = {
    registerCsiHandler: () => ({ dispose() {} }),
    registerDcsHandler: () => ({ dispose() {} }),
    registerOscHandler: (ident, cb) => {
      osc.set(ident, [...(osc.get(ident) ?? []), cb])
      return { dispose() {} }
    },
  }
  const swallowed = async (ident: number, data: string) => {
    for (const cb of osc.get(ident) ?? []) if (await cb(data)) return true
    return false
  }
  return { parser, swallowed }
}

describe('muting colour queries', () => {
  it('swallows the plain colour queries and lets a plain set through', async () => {
    const { parser, swallowed } = fakeParser()
    muteQueries({ parser })
    for (const ident of [10, 11, 12]) assert.equal(await swallowed(ident, '?'), true, `OSC ${ident};?`)
    assert.equal(await swallowed(10, 'red'), false, 'OSC 10;red sets the colour')
  })

  it('swallows every sequence that holds a colour query', { todo: 'set+query and OSC 4 queries are answered by the page' }, async () => {
    const { parser, swallowed } = fakeParser()
    muteQueries({ parser })
    for (const [ident, data] of [[10, 'red;?'], [11, 'blue;?'], [4, '1;?'], [4, '1;red;2;?']] as const)
      assert.equal(await swallowed(ident, data), true, `OSC ${ident};${data}`)
  })
})
