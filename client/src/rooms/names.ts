// A room in words: its name, who a message is from and for, and why a member's messages wait.

import { roomsOf } from '@agentloft/sdk/layout.ts'
import type { Layout, AgentStatus, RoomInfo, RoomMember, RoomPause } from '@agentloft/sdk/protocol.gen.ts'

/** The rooms a window knows, by id. */
export type Rooms = ReadonlyMap<number, RoomInfo>

export const roomName = (r: RoomInfo | undefined): string => r?.title ?? 'Room'

/** The open room a tab's agent is in, and its place there; null for none. */
export function seatOf(rooms: Rooms, terminal: number): { room: RoomInfo; member: RoomMember } | null {
  for (const room of rooms.values()) {
    if (room.ended) continue
    const member = room.members.find((m) => m.terminal === terminal)
    if (member) return { room, member }
  }
  return null
}

/** The rooms these terminals are in, each once, with the members here and what they have not read together. */
export function seatsOf(rooms: Rooms, terminals: readonly number[]): { room: RoomInfo; members: RoomMember[]; unread: number }[] {
  return [...rooms.values()].flatMap((room) => {
    const members = room.ended ? [] : room.members.filter((m) => terminals.includes(m.terminal))
    return members.length ? [{ room, members, unread: members.reduce((n, m) => n + m.unread, 0) }] : []
  })
}

/** The open rooms with no pane anywhere: their agents go on, and the person has to find them again. */
export function hiddenRooms(rooms: Rooms, l: Layout): RoomInfo[] {
  const shown = new Set([...l.main, ...l.left, ...l.right, ...l.bottom, ...l.overlays].flatMap(roomsOf))
  return [...rooms.values()].filter((r) => !r.ended && !shown.has(r.id))
}

/** A room in a few words: how many agents, and what waits. */
export function roomWords(r: RoomInfo): string {
  const n = r.members.length
  const unread = r.members.reduce((sum, m) => sum + m.unread, 0)
  return [n === 1 ? '1 agent' : `${n} agents`, ...(unread ? [`${unread} unread`] : []), ...(r.paused ? ['paused'] : [])].join(', ')
}

/** What a member's row says of its unread messages: how many, and what they wait for. Null: nothing to say. */
export function waitWords(m: RoomMember, paused: boolean, status: AgentStatus | undefined): string | null {
  if (m.unread === 0) return m.auto ? null : 'automatic delivery is off'
  const n = `${m.unread} unread`
  if (paused) return n
  if (m.wait === 'off') return `${n}: you turned automatic delivery off`
  if (m.wait === 'told') return `${n}: told, not read yet`
  if (status === 'needsYou') return `${n}: waits until you answer what it asks`
  if (status === 'waiting') return `${n}: waits until you send or clear what you typed there`
  return `${n}: gets it when its turn ends`
}

/** Why a room is paused, and what that means. */
export function pauseWords(why: RoomPause, limit: number | null): { title: string; text: string } {
  switch (why) {
    case 'limit':
      return {
        title: limit === null ? 'Paused: it ran for long without you' : `Paused after ${limit} ${limit === 1 ? 'delivery' : 'deliveries'} without you`,
        text: 'Nobody pressed Enter in a member’s tab during that time, so the agents may be going in circles. Nothing is lost: messages wait until you resume.',
      }
    case 'restart':
      return { title: 'Paused because agentloft restarted', text: 'Everyone is still in the room, and unread messages were kept.' }
    case 'person':
      return { title: 'You paused this room', text: 'Agents can still send and read. Nobody is told about new messages until you resume.' }
  }
}

/** A document's place: everyone's, or one member's own. */
export function docGroups<T extends { path: string }>(docs: readonly T[]): { member: string | null; docs: { name: string; doc: T }[] }[] {
  const out = new Map<string | null, { name: string; doc: T }[]>()
  for (const doc of docs) {
    const parts = doc.path.split('/')
    const member = parts[0] === 'members' ? (parts[1] ?? null) : null
    const name = parts.slice(member === null ? 1 : 2).join('/') || doc.path
    out.set(member, [...(out.get(member) ?? []), { name, doc }])
  }
  // Everyone's first, then the members by name.
  return [...out].map(([member, list]) => ({ member, docs: list })).toSorted((a, b) => (a.member === null ? -1 : b.member === null ? 1 : a.member.localeCompare(b.member)))
}
