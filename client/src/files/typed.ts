// What is known of a text the person has and of its file on the disk, and what follows from each thing that happens to
// them: plain data and rules, with no disk, page or clock (documents.ts has those). Two rules hold whatever the order:
//
// - A typed text is never gone without a choice. `unsaved` is the one answer to "is it on the disk for certain", and
//   whoever lets go of a text, or tells the person that it is safe, asks that.
// - A text of somebody else's that the person has not seen is never written over without a click. `base.text` is the one
//   thing that allows it: a text the person typed over, chose over, or made. Null, it allows nothing.

import type { FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'

/** The file as it was on disk once. `text` is null for one that is not text. */
export interface Version {
  revision: string
  text: string | null
  is: FilesReadResult
}

/** Two texts, and the person has to say which: theirs, or what is on disk ('gone': no file). */
export interface Conflict {
  disk: Version | 'gone'
  /** The name of a file beside it that holds a second text of somebody's. */
  other: string | null
  /** The person's text comes from an earlier window, from this time (ms since the epoch). */
  draft: number | null
}

export interface Typed {
  /** What the person has. */
  text: string
  /** The version a save goes over. Its `text` is null while what is on the disk was never seen under the person's. */
  base: Version
  conflict: Conflict | null
  /** The file is gone, and the person wants it back: until one is made or found. */
  anew: boolean
  /** The text on its way to the disk. Null too when the person gave it up meanwhile. */
  flying: string | null
  /** A text was sent and not answered: only the file says whether it is there. */
  unsure: boolean
  /** Such texts: found on the disk, they are the person's own. */
  sent: string[]
}

const plain = (s: string) => (s.includes('\r\n') ? s.replaceAll('\r\n', '\n') : s)
/** Whether two texts are one in the file that is `is`: a save keeps its line ends whatever the text has (`as_it_was` in the
 * daemon's save.rs), but where they are mixed each line has the end the text gives it. */
export const same = (a: string | null, b: string | null, is: FilesReadResult) =>
  a !== null && b !== null && (a === b || (is.text?.lineEnds !== 'mixed' && plain(a) === plain(b)))

/** The line ends of a text, as the daemon says them (text.rs). */
export function lineEnds(text: string): 'lf' | 'crlf' | 'mixed' {
  const all = text.split('\n').length
  const crlf = text.split('\r\n').length
  return crlf === 1 ? 'lf' : crlf === all ? 'crlf' : 'mixed'
}

/** A version nobody's text was typed over. */
const unseen = (v: Version, revision: string): Version => ({ ...v, text: null, revision })

export const fresh = (base: Version): Typed => ({ text: base.text ?? '', base, conflict: null, anew: false, flying: null, unsure: false, sent: [] })

/** The person's text differs from what they last saw on the disk, or waits for them. */
const theirs = (t: Typed) => t.conflict !== null || t.anew || !same(t.text, t.base.text, t.base.is)

/** Whether the disk may have another text than the person. */
export const unsaved = (t: Typed): boolean => theirs(t) || t.unsure || t.flying !== null

/** `crossed`: typed over a text its page did not have any more by the time it was handed over. What took its place is on
 * the disk, and the person has not seen it. */
export function typed(t: Typed, text: string, crossed: boolean): void {
  t.text = text
  if (!crossed || t.base.text === null || same(text, t.base.text, t.base.is)) return
  t.conflict ??= { disk: t.base, other: null, draft: null }
  t.base = unseen(t.base, '')
}

/** Whether `text`, typed over a file with such line ends, differs from `v` in line ends that are the person's own: theirs
 * mixed them, and the file there does not any more. By `same` alone it would count as saved, and nothing of it is. */
export const endsDiffer = (text: string, over: string | undefined, v: Version): boolean =>
  over === 'mixed' && v.is.text?.lineEnds !== 'mixed' && v.text !== text && same(v.text, text, v.is)

/** A text an earlier window left, typed over `revision`. */
export function offered(t: Typed, d: { text: string; revision: string; time: number; lineEnds: 'lf' | 'crlf' | 'mixed' }, disk: Conflict['disk']): void {
  t.text = d.text
  if (disk !== 'gone' && disk.revision !== d.revision) {
    const { is } = disk
    t.base = unseen({ ...disk, is: is.text ? { ...is, text: { ...is.text, lineEnds: d.lineEnds } } : is }, d.revision)
  }
  t.conflict = { disk, other: null, draft: d.time }
}

/** The person's text goes over the version they were shown, or makes the file again. One that a save would not change goes
 * nowhere, but only the file says whether it is still that one: until then the text is not saved, and nothing else that is
 * there is the person's. */
export function keep(t: Typed, shown: Conflict['disk']): void {
  const nothing = shown !== 'gone' && same(t.text, shown.text, shown.is)
  t.anew = shown === 'gone'
  // Whatever is under the name by then is not what they were told of.
  t.base = shown === 'gone' ? { ...t.base, text: null } : nothing ? unseen(shown, shown.revision) : shown
  t.unsure ||= nothing
  t.conflict = null
}

/** The person has this version now, and nothing of their own over it. A text sent before may still be on the disk: this
 * one goes over it. */
export function take(t: Typed, v: Version): void {
  // One that is not text any more is an empty one: its pane shows what it is.
  t.base = { ...v, text: v.text ?? '' }
  t.text = v.text ?? ''
  t.conflict = null
}

/** The person gives up what is not saved, wherever it is: what is on the disk in the end is what they have. */
export function giveUp(t: Typed): void {
  const disk = t.conflict?.disk
  take(t, disk && disk !== 'gone' ? disk : t.base)
  t.anew = false
  t.flying = null
  t.unsure = false
  t.sent = []
}

/** The text that was sent is the version `v` now. */
export function landed(t: Typed, v: Version): void {
  const givenUp = t.flying === null && !unsaved(t)
  t.flying = null
  t.unsure = false
  t.anew = false
  t.sent = []
  if (givenUp) t.text = v.text ?? ''
  if (t.conflict?.draft) {
    t.conflict = { ...t.conflict, disk: v }
    t.base = unseen(v, '')
  } else {
    // What it was typed over is gone under the person's own text: nothing is left to choose.
    t.conflict = null
    t.base = v
  }
}

/** The text that was sent was refused: the same one on the disk is somebody else's. */
export const refused = (t: Typed): void => void (t.flying = null)

/** Nobody knows what became of `text`. */
export function lost(t: Typed, text: string): void {
  const givenUp = t.flying === null && !unsaved(t)
  t.flying = null
  if (givenUp) return
  t.unsure = true
  t.sent.push(text)
}

/** The disk was read, and there is no file. */
export function missing(t: Typed, other: string | null): void {
  t.unsure = false
  if (!theirs(t)) t.sent = []
  else if (!t.anew) t.conflict = { disk: 'gone', other: other ?? t.conflict?.other ?? null, draft: t.conflict?.draft ?? null }
}

/** The disk was read, and `v` is there; `other`: the last save found a second text of somebody's. What it means:
 * `same`: nothing new; `saved`: it is the person's text; `over`: theirs goes over it;
 * `changed`: it is a new text, and nothing of the person's is in its way; `ask`: they have to choose. */
export function found(t: Typed, v: Version, other: string | null): 'same' | 'saved' | 'over' | 'changed' | 'ask' {
  const c = t.conflict
  const second = other ?? c?.other ?? null
  const had = unsaved(t)
  const mine = theirs(t)
  const ends = mine && endsDiffer(t.text, t.base.is.text?.lineEnds, v) && !t.sent.includes(v.text!)
  t.unsure = false
  t.anew = false
  // The person is told of a second text, whatever is under the name now, and of line ends of theirs that are not there.
  if (second === null && !ends) {
    if (same(v.text, t.text, v.is)) {
      t.base = v
      t.conflict = null
      t.sent = []
      return had ? 'saved' : 'same'
    }
    if (!c?.draft && (same(v.text, t.base.text, v.is) || t.sent.some((s) => same(v.text, s, v.is)))) {
      t.base = v
      t.conflict = null
      return 'over'
    }
    if (!mine) {
      t.sent = []
      // Not text any more: its pane says so, and a save would be refused.
      if (v.text === null) return 'same'
      take(t, v)
      return 'changed'
    }
  }
  t.conflict = { disk: v, other: second, draft: c?.draft ?? null }
  return 'ask'
}
