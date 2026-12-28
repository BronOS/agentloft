// A view that takes the person's notes on what it shows (ADR 0065): core's header with Notes and Send, and the notes beside
// the page, as a file has them. The page marks its text, and hears no word of a note.

import type { ViewInfo, ViewNotes } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useId, useLayoutEffect, type ComponentProps, type ReactNode } from 'react'
import { useApp, useHere, useWin } from '../../context.ts'
import { hideOverlays } from '../../main/Overlays.tsx'
import { NotesBar, NotesTrouble, WithNotes } from '../../notes/Notes.tsx'
import { useSending } from '../../notes/sending.tsx'
import { count } from '../../notes/store.ts'
import { Icon } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { focusDrawnPage, HostsContext, inOverlay, ViewHeader, ViewPlace } from '../ViewHost.tsx'
import { deskOfItem } from './desk.ts'
import { itemPane } from './pane.ts'

type Head = Omit<ComponentProps<typeof ViewHeader>, 'v' | 'notes'>

export default function ItemPane({ v, notes, extra, onClose, ...head }: Head & { v: ViewInfo; notes: ViewNotes }): ReactNode {
  const { session, model } = useApp()
  const { actions, project, layout } = useWin()
  const here = useHere()
  const hosts = useContext(HostsContext)
  const { placement } = v
  const desk = deskOfItem(v, notes, model.views)
  const listId = useId()
  // Before the page is drawn: it asks for the notes as it starts.
  useLayoutEffect(() => hosts.setNotes(placement, desk.open), [hosts, placement, desk])
  const at = v.project ?? project?.id ?? ''
  const sending = useSending(
    desk,
    itemPane(session, v, notes, at, (shown) => {
      if (shown) onClose?.()
      actions.closeView(placement, { asked: true })
      if (shown) hideOverlays()
    }),
  )
  const kept = () => {
    const n = count(desk.notes())
    // On their way they are not kept: what becomes of the send is said then.
    if (n && !desk.view().sending) toast(`${n === 1 ? 'Your note is' : `Your ${n} notes are`} kept: open ${desk.subject.name} again to go on`)
    onClose?.()
  }
  const toTab = async () => {
    if ((await actions.move({ kind: 'view', placement }, { kind: 'tab' })) !== null) here.pick(at, { view: placement })
  }
  const over = inOverlay(layout, placement)
  const page = <ViewPlace placement={placement} />
  return (
    <>
      <ViewHeader
        {...head}
        v={v}
        onClose={kept}
        notes={
          sending ? (
            <>
              <NotesBar desk={desk} listId={listId} sending={sending} />
              <span className="sep" aria-hidden="true" />
            </>
          ) : null
        }
        extra={
          <>
            {extra}
            {over ? (
              <button type="button" className="al-ghost al-icon al-small" aria-label="Move to a tab" title="Move to a tab" onClick={() => void toTab()}>
                <Icon name="window" />
              </button>
            ) : null}
          </>
        }
      />
      <div className="item" data-item={placement}>
        {sending ? <NotesTrouble desk={desk} sending={sending} /> : null}
        {sending ? (
          <WithNotes desk={desk} listId={listId} toText={() => focusDrawnPage(placement)} sending={sending}>
            <div className="fbody">{page}</div>
          </WithNotes>
        ) : (
          page
        )}
      </div>
    </>
  )
}
