// The sign on a member's tab: it is in a room, with how many messages it has not read. A click opens the room; from the
// keyboard, the tab's menu does.

import { useContext, type ReactNode } from 'react'
import { WinContext } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { seatOf } from './names.ts'

/** `still`: only a sign, in a menu's item that does something else. */
export function RoomSign({ terminal, still = false }: { terminal: number; still?: boolean }): ReactNode {
  const win = useContext(WinContext)
  const seat = win ? seatOf(win.rooms, terminal) : null
  if (!win || !seat) return null
  const { room, member } = seat
  const label = `in the room ${room.title}${member.unread ? `, ${member.unread} unread` : ''}`
  const inside = (
    <>
      <Icon name="room" />
      {member.unread ? <span className="al-badge al-quiet">{member.unread}</span> : null}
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
      title={`In the room “${room.title}” as ${member.name}. Click to open it.`}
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
