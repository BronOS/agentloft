// The desks of the views that take notes. Each view has its own, and all of one item keep their notes in one place.

import type { PlacementId, ViewInfo, ViewNotes } from '@agentloft/sdk/protocol.gen.ts'
import { notesKey } from '../../files/keys.ts'
import { Desk } from '../../notes/desk.ts'
import { notesStore } from '../../notes/store.ts'
import type { TextPassage } from '../pageFile.ts'
import { itemSubject } from './subject.ts'

/** A desk outlives its pane, which goes while the overlays are hidden or another tab is shown, and its page does not. */
const desks = new Map<PlacementId, Desk<TextPassage>>()

export function deskOfItem(v: ViewInfo, notes: ViewNotes, open: Readonly<Record<number, unknown>>): Desk<TextPassage> {
  const subject = itemSubject(v, notes)
  const had = desks.get(v.placement)
  if (had?.subject.key === subject.key) return had
  for (const p of desks.keys()) if (!(p in open)) desks.delete(p)
  const desk = new Desk(notesStore, subject)
  desks.set(v.placement, desk)
  return desk
}

notesKey.item = (placement) => desks.get(placement)?.key()
