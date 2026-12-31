// Where each project's window was: its last bounds, and whether it filled the screen. A project's window that is opened
// again, after a restart or in the same run, comes back there. Kept in `places.json`, apart from the windows that were
// open (`windows.json`): a closed window is forgotten there, its place is not.

import type { BrowserWindow, Rectangle } from 'electron'
import { join } from 'node:path'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { readSaved, windowSaver, type Filled, type Saved } from './windows.ts'

const FILE = 'places.json'
/** More projects than anybody opens; the one longest untouched goes. */
const MOST = 200
/** Each of them with the longest names there are. */
const MAX_BYTES = 128 * 1024

export type Place = Saved & { project: ProjectId; bounds: Rectangle }

/** How a window is now. Full screen and maximised are kept beside the bounds it goes back to. `wanted`: what it is about to
 * become. */
export function placeNow(w: Pick<BrowserWindow, 'getBounds' | 'getNormalBounds' | 'isFullScreen' | 'isMaximized'>, wanted?: Filled): { bounds: Rectangle; filled?: Filled } {
  const normal = w.getNormalBounds()
  const filled = wanted ?? (w.isFullScreen() ? 'screen' : w.isMaximized() ? 'max' : undefined)
  // A system that does not know them says an empty place.
  return { bounds: normal.width > 0 && normal.height > 0 ? normal : w.getBounds(), ...(filled ? { filled } : {}) }
}

/** When a project window is remembered: as it moves, changes size or fills the screen, and as it is asked to close. Not
 * once it closes, nor while the app ends: the system takes a window out of full screen on its way, and the windows closed
 * before it are gone from the list, though they come back at the next start.
 *
 * `note` keeps its place, `save` the list of open windows, `tell` tells the others. */
export function follow(w: { on(event: never, cb: () => void): unknown }, d: { ending: () => boolean; hidden: () => boolean; note: () => void; save: () => void; tell: () => void }) {
  let closes = false
  const remember = () => {
    if (closes || d.ending()) return
    d.note()
    d.save()
  }
  const changed = () => {
    if (d.hidden()) return
    remember()
    d.tell()
  }
  for (const e of ['moved', 'resized', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) w.on(e as never, changed)
  return {
    changed,
    /** It is asked to close: its last place, also where no move or resize was heard of. */
    asked: remember,
    /** Nothing holds it any more; or its page does after all. */
    closes: (yes: boolean): void => void (closes = yes),
    /** It is gone, and from the list too, unless the app ends. */
    closed(): void {
      if (d.ending() || d.hidden()) return
      d.save()
      d.tell()
    },
  }
}

const same = (a: Saved, b: Pick<Saved, 'project' | 'daemon'>): boolean => a.project === b.project && a.daemon === b.daemon

/** The list with this place first. */
export const noted = (list: readonly Place[], p: Place): Place[] => [p, ...list.filter((x) => !same(x, p))].slice(0, MOST)

/** Where a window for this project goes. For a window that names none, where the last one of that daemon was: the page
 * goes to the project that was shown last. */
export const placeFor = (list: readonly Place[], daemon: string | undefined, project: ProjectId | null): Place | undefined =>
  list.find((p) => p.daemon === daemon && (project === null || p.project === project))

export interface Places {
  all(): readonly Place[]
  note(p: Place): void
  /** Nothing more of that daemon's. */
  forget(daemon: string): void
  /** Writes what is not written yet. */
  flush(): Promise<void>
}

export async function places(userData: string): Promise<Places> {
  const path = join(userData, FILE)
  let list = (await readSaved(path, MAX_BYTES, MOST)).filter((p): p is Place => p.project !== null && p.bounds !== undefined)
  const saver = windowSaver(path)
  return {
    all: () => list,
    note(p) {
      if (JSON.stringify(list[0]) === JSON.stringify(p)) return
      list = noted(list, p)
      saver.save(list)
    },
    forget(daemon) {
      list = list.filter((p) => p.daemon !== daemon)
      saver.save(list)
    },
    flush: () => saver.flush(),
  }
}
