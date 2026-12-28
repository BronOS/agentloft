// A folder outside a project that it may show files from, or also change them in (ADR 0060): the person's yes, given in
// this window, and in the desktop app again in the system's own dialog.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { Session } from '../session/session.ts'

/** Allows the folder; false when the person said no in the system's dialog. */
export async function allowFolder(session: Session, project: string, folder: string, change: boolean): Promise<boolean> {
  const what = { project, folder, change }
  const approval = bridge ? await bridge.confirmWiden({ kind: 'folder', ...what }) : undefined
  if (approval === null) return false
  await session.call('folders.allow', { ...what, ...(approval === undefined ? {} : { approval }) })
  return true
}
