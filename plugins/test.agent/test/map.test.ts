import { mapHook, opts, replyOf } from '../backend/map.ts'

function eq(a: unknown, b: unknown) {
  const x = JSON.stringify(a)
  const y = JSON.stringify(b)
  if (x !== y) throw new Error(`${x} !== ${y}`)
}

Deno.test('hooks_map_one_to_one', () => {
  eq(mapHook('busy', {}), { status: 'busy' })
  eq(mapHook('waiting', { session_id: 's1' }), { status: 'waiting', sessionId: 's1' })
  eq(mapHook('needsYou', { session_id: 's1', title: 'Fixing' }), { status: 'needsYou', sessionId: 's1', title: 'Fixing' })
  // Not a status an adapter reports: no status, the rest still read.
  eq(mapHook('starting', { session_id: 's2' }), { sessionId: 's2' })
  eq(mapHook('exited', {}), {})
  eq(mapHook('bogus', null), {})
  eq(mapHook('busy', [1]), { status: 'busy' })
  eq(mapHook('busy', { session_id: 7, title: null }), { status: 'busy' })
})

Deno.test('a waiting hook keeps its reply', () => {
  eq(replyOf('waiting', { last_assistant_message: 'hi' }, 't0'), { markdown: 'hi', at: 't0', turnId: 't0' })
  eq(replyOf('busy', { last_assistant_message: 'hi' }, 't0'), null)
  eq(replyOf('waiting', {}, 't0'), null)
})

Deno.test('options', () => {
  eq(opts(['model=m1', 'n=3', 'x', 'place={"kind":"tab"}']), { model: 'm1', n: 3, place: { kind: 'tab' } })
})
