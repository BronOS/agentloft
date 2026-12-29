// A file outside agentloft: in the system's own app, and in Finder or the file manager, which are the desktop app's alone,
// in a window on this computer's daemon (its main process asks the daemon where the file is, and refuses what would run);
// everywhere else a download.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { Session } from '../session/session.ts'
import { toast } from '../ui/toast.tsx'
import type { Drop, Told, Upload, Uploaded } from './uploads.tsx'

const app = bridge

export const notLoaded = (what: string) => `The ${what} could not start: agentloft was updated or stopped while this page was open. Reload it.`

/** Shows the file in its folder; null where that cannot be. */
export const reveal = app?.reveal ? (project: string, path: string) => app.reveal!(project, path) : null

/** Opens the file with the system's app for its kind; null where that cannot be. */
export const openInSystem = app?.openInSystem ? (project: string, path: string) => app.openInSystem!(project, path) : null

export const REVEAL = app?.platform === 'mac' ? 'Reveal in Finder' : 'Show in file manager'

/** Gives the person the file, or the folder as a .zip, and shows how that goes; it says itself why when it fails. Null in
 * the app on this computer: the file is here already, and Reveal shows it. `pressed`: when the person asked for it. */
export const download = app ? null : bring

/** The same for a file a plugin keeps itself, in the app too: it is in no folder there to show. */
export const saveCopy = bring

function bring(session: Session, project: string, path: string, pressed = performance.now()): Promise<void> {
  return import('./downloads.tsx').then(
    (m) => m.download(session, project, path, pressed),
    () => toast(notLoaded('download'), { error: true }),
  )
}

function noUpload(paths: null[]): Uploaded {
  const message = notLoaded('upload')
  toast(message, { error: true })
  return { paths, error: { code: 'unavailable', message } }
}

/** Uploads files into the project, and says itself how that goes. Null where a download is: there the person's files and
 * the project's are on one disk. */
export const upload = app
  ? null
  : (session: Session, up: Upload, told: Told): Promise<Uploaded> =>
      import('./uploads.tsx').then(
        (m) => m.upload(session, up, told),
        () => noUpload(up.files.map(() => null)),
      )

/** Puts what the person dropped into the project, and says itself how that goes: the app on this computer knows where it is,
 * and the daemon copies it from there; everywhere else it goes up. */
export const drop = (session: Session, dropped: Drop, told: Told): Promise<Uploaded> =>
  import('./uploads.tsx').then(
    (m) => m.drop(session, dropped, told),
    () => noUpload([]),
  )
