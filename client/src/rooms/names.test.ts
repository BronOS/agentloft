import type { RoomInfo, RoomMember } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { docGroups, hiddenRooms, pauseWords, roomWords, seatOf, seatsOf, waitWords } from './names.ts'
import { merge } from './useLog.ts'

const m = (over: Partial<RoomMember> = {}): RoomMember => ({ terminal: 2, name: 'tests', coordinator: false, unread: 1, auto: true, opened: false, ...over })
const room = (over: Partial<RoomInfo> = {}) => ({ id: 1, project: 'p1', title: 'Retries', plugin: 'a', ended: false, members: [m()], last: 0, docs: 0, ...over }) as RoomInfo
const at = (seq: number) => ({ seq, from: { kind: 'system' as const }, to: { kind: 'all' as const }, text: `${seq}`, at: 0 })

describe('a member’s row', () => {
  it('says how many wait and what for', () => {
    expect(waitWords(m({ unread: 0 }), false, 'busy')).toBeNull()
    expect(waitWords(m(), false, 'busy')).toBe('1 unread: gets it when its turn ends')
    expect(waitWords(m(), false, 'waiting')).toBe('1 unread: waits until you send or clear what you typed there')
    expect(waitWords(m({ wait: 'told' }), false, 'waiting')).toBe('1 unread: told, not read yet')
    expect(waitWords(m({ wait: 'off', auto: false }), false, 'waiting')).toBe('1 unread: you turned automatic delivery off')
    expect(waitWords(m({ unread: 0, auto: false }), false, 'waiting')).toBe('automatic delivery is off')
  })
  it('gives no reason while the whole room is paused: its notice does', () => {
    expect(waitWords(m({ unread: 3, wait: 'told' }), true, 'busy')).toBe('3 unread')
  })
})

it('a tab’s sign is for the open room it is in', () => {
  expect(seatOf(new Map([[1, room()]]), 2)?.member.name).toBe('tests')
  expect(seatOf(new Map([[1, room()]]), 3)).toBeNull()
  expect(seatOf(new Map([[1, room({ ended: true })]]), 2)).toBeNull()
})

it('a group’s tab has one sign a room, counting its members’ unread together', () => {
  const two = room({ members: [m({ unread: 2 }), m({ terminal: 3, name: 'docs' }), m({ terminal: 9, name: 'elsewhere', unread: 5 })] })
  const other = room({ id: 2, title: 'Other', members: [m({ terminal: 4, unread: 0 })] })
  const seats = seatsOf(new Map([[1, two], [2, other], [3, room({ id: 3, ended: true })]]), [2, 3, 4])
  expect(seats.map((s) => [s.room.id, s.members.map((x) => x.name), s.unread])).toEqual([[1, ['tests', 'docs'], 3], [2, ['tests'], 0]])
})

it('an open room with no pane anywhere is hidden, and is told in a few words', () => {
  const none = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }
  const all = new Map([[1, room()], [2, room({ id: 2, ended: true })]])
  expect(hiddenRooms(all, none).map((r) => r.id)).toEqual([1])
  expect(hiddenRooms(all, { ...none, right: [{ room: 1 }] })).toEqual([])
  expect(hiddenRooms(all, { ...none, main: [{ kind: 'group', id: 'g', members: [{ kind: 'pane', terminal: 5 }, { kind: 'room', room: 1 }] }] })).toEqual([])
  expect(roomWords(room())).toBe('1 agent, 1 unread')
  expect(roomWords(room({ members: [m({ unread: 0 }), m({ terminal: 3, unread: 0 })], paused: 'person' }))).toBe('2 agents, paused')
})

it('a pause names the limit it reached', () => {
  expect(pauseWords('limit', 40).title).toBe('Paused after 40 deliveries without you')
  expect(pauseWords('person', 40).title).toBe('You paused this room')
})

it('documents stand by place: the shared ones first, then each member’s', () => {
  const docs = ['members/tests/report.md', 'shared/plan.md', 'members/docs/a/b.md', 'shared/notes.md'].map((path) => ({ path }))
  expect(docGroups(docs).map((g) => [g.member, g.docs.map((d) => d.name)])).toEqual([
    [null, ['plan.md', 'notes.md']],
    ['docs', ['a/b.md']],
    ['tests', ['report.md']],
  ])
})

it('messages fetched twice stand once, in order', () => {
  expect(merge([at(3), at(4)], [at(1), at(3), at(5)]).map((x) => x.seq)).toEqual([1, 3, 4, 5])
})
