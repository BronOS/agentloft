// A file in the system's own app, and in Finder or the file manager: the desktop app's alone, in a window on this
// computer's daemon. Its main process asks the daemon where the file is, and refuses what would run.

import { bridge } from '@agentloft/sdk/bridge.ts'

const app = bridge

/** Shows the file in its folder; null where that cannot be. */
export const reveal = app?.reveal ? (project: string, path: string) => app.reveal!(project, path) : null

/** Opens the file with the system's app for its kind; null where that cannot be. */
export const openInSystem = app?.openInSystem ? (project: string, path: string) => app.openInSystem!(project, path) : null

export const REVEAL = app?.platform === 'mac' ? 'Reveal in Finder' : 'Show in file manager'
