// The sign on a member's tab: it is in a room, with how many messages it has not read. A click opens the room; from the
// keyboard, the tab's menu does.

import { useContext, type ReactNode } from 'react'
import { WinContext } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { seatsOf } from './names.ts'

/** A group's or a split's tab: one sign for each room its members are in. */
export function RoomSigns({ terminals }: { terminals: readonly number[] }): ReactNode {
  const win = useContext(WinContext)
  if (!win) return null
  return seatsOf(win.rooms, terminals).map((s) => (
    <RoomSign key={s.room.id} terminal={s.members[0]!.terminal} among={terminals} />
  ))
}

/** `among`: the terminals counted together, a group's. `still`: only a sign, in a menu's item that does something else. */
export function RoomSign({ terminal, among, still = false }: { terminal: number; among?: readonly number[]; still?: boolean }): ReactNode {
  const win = useContext(WinContext)
  const seat = win ? seatsOf(win.rooms, among ?? [terminal]).find((s) => s.members.some((m) => m.terminal === terminal)) : null
  if (!win || !seat) return null
  const { room, members, unread } = seat
  const label = `in the room ${room.title}${unread ? `, ${unread} unread` : ''}`
  const inside = (
    <>
      <Icon name="room" />
      {unread ? <span className="al-badge al-quiet">{unread}</span> : null}
    </>
  )
  if (still)
    return (
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawn mark with a count, not a picture
      <span className="rsign still" role="img" aria-label={label}>
        {inside}
      </span>
    )
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- in a tab, which is a button: the keyboard's way is the tab's menu
    <span
      className="rsign"
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawn mark with a count, not a picture
      role="img"
      aria-label={label}
      title={`In the room “${room.title}” as ${members.map((m) => m.name).join(', ')}. Click to open it.`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        void win.actions.showRoom(room.id)
      }}
    >
      {inside}
    </span>
  )
}
