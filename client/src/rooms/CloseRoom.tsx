// The question before a room ends. A room's ✕ offers to hide it instead, which loses nothing, so Hide has the focus
// there; "End this room…" was asked for by name, and only ends it.

import type { RoomInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Fragment, useId, useState, type ReactNode } from 'react'
import { useWin } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { endCloses, saveEndCloses } from './endCloses.ts'

export function CloseRoom({
  open,
  room,
  hides,
  onClose,
  onHide,
  onEnd,
}: {
  open: boolean
  room: RoomInfo | null
  hides: boolean
  onClose: () => void
  onHide: (room: number) => void
  /** `close`: the members' tabs to close with it. */
  onEnd: (room: number, close: number[]) => void
}): ReactNode {
  const { tabs } = useWin()
  const id = useId()
  const [closes, setCloses] = useState(false)
  // Each time it opens, the box is as the person last left it when they ended a room.
  const [shown, setShown] = useState<number | null>(null)
  if ((room?.id ?? null) !== shown) {
    setShown(room?.id ?? null)
    if (room) setCloses(endCloses())
  }
  const n = room?.members.length ?? 0
  const opened = room?.members.filter((m) => m.opened) ?? []
  const end = () => {
    if (!room) return
    if (opened.length) saveEndCloses(closes)
    onEnd(room.id, closes ? opened.map((m) => m.terminal) : [])
  }
  const stay = n === 0 ? 'Nobody can join it any more' : `${n === 1 ? 'Its agent' : `Its ${n} agents`} can’t send messages here any more`
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`${hides ? 'Close the room' : 'End the room'} “${room?.title ?? ''}”?`}
      width={460}
      foot={
        <>
          <button type="button" {...(hides ? {} : { 'data-autofocus': true })} onClick={onClose}>
            Cancel
          </button>
          {hides ? (
            <button type="button" data-autofocus onClick={() => room && onHide(room.id)}>
              Hide
            </button>
          ) : null}
          <button type="button" className="al-danger" onClick={end}>
            End the room
          </button>
        </>
      }
    >
      {hides ? (
        <p style={{ margin: '0 0 8px' }}>
          <b>Hide it:</b> the room goes on, and you can open it again.
        </p>
      ) : null}
      <p style={{ margin: 0 }}>
        {hides ? <b>End it: </b> : null}
        {hides ? stay[0]!.toLowerCase() + stay.slice(1) : stay}. You can still read the room. This can’t be undone.
      </p>
      {opened.length ? (
        <label className="cdq" htmlFor={`${id}-tabs`}>
          <input id={`${id}-tabs`} type="checkbox" checked={closes} onChange={(e) => setCloses(e.target.checked)} />
          <span>
            {opened.length === 1 ? 'When it ends, also close the tab opened for it: ' : `When it ends, also close the ${opened.length} tabs opened for it: `}
            {opened.map((m, i) => (
              <Fragment key={m.terminal}>
                {i ? ', ' : ''}
                <b>{m.name}</b>
                {tabs.get(m.terminal)?.agent?.status === 'busy' ? ' (still working)' : ''}
              </Fragment>
            ))}
          </span>
        </label>
      ) : null}
    </Dialog>
  )
}
