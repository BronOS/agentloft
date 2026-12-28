// The desks of the open files.

import { Desk } from '../../notes/desk.ts'
import { count, NONE, notesStore, type NotesStore } from '../../notes/store.ts'
import type { Passage } from '../../plugins/pageFile.ts'
import { notesKey } from '../keys.ts'
import { fileSubject, type Where } from './subject.ts'

/** The desk of each open file: it outlives its pane, which goes while the overlays are hidden and its page does not. */
const desks = new Map<number, { generation: number; desk: Desk<Passage> }>()

export function deskOf(f: { id: number; generation: number } & Where, open: Readonly<Record<number, unknown>>): Desk<Passage> {
  const had = desks.get(f.id)
  if (had?.generation === f.generation) return had.desk
  for (const id of desks.keys()) if (!(id in open)) desks.delete(id)
  const desk = new Desk(notesStore, fileSubject(f))
  desks.set(f.id, { generation: f.generation, desk })
  return desk
}

/** Files have other names now: their notes go along. All are taken out first, for two may have changed names. */
export function follow(store: NotesStore, project: string, moves: readonly { was: string; path: string }[]): void {
  const taken = moves
    .map((m) => ({ to: fileSubject({ project, path: m.path }), from: fileSubject({ project, path: m.was }) }))
    .map((m) => ({ ...m, notes: store.now(m.from) }))
    .filter((t) => count(t.notes) > 0)
  for (const t of taken) store.set(t.from, NONE)
  for (const t of taken) store.back(t.to, t.notes)
}

/** Open files have other names now: their notes go along, and so does what is still on its way to an agent. */
export function notesFollow(project: string, moves: readonly { was: string; path: string; file: number; generation: number }[]): void {
  follow(notesStore, project, moves)
  for (const m of moves) {
    const had = desks.get(m.file)
    if (had?.generation === m.generation) had.desk.move(fileSubject({ project, path: m.path }))
  }
}

notesKey.press = (file) => desks.get(file)?.desk.key()
