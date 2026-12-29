// A daemon whose bundled Gmail plugin talks to Google's stand-in (testkit/google) instead of Google: the plugin is a copy
// with `backend/google.js` replaced, the daemon's own requests go to the stand-in's server, and the browser's consent page
// comes from there too. Any other address of Google's fails the browser's request.

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginId } from '@agentloft/sdk/protocol.gen.ts'
import type { BrowserContext } from '@playwright/test'
import { PictureServers } from '../../testkit/google/pictures.ts'
import { CLIENT, GoogleSignIn } from '../../testkit/google/server.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { KNOBS } from './goals/plugin-helpers.ts'

export { CLIENT }
export const GMAIL = 'agentloft.gmail' as PluginId
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const STAND_IN = join(ROOT, 'testkit', 'google')

export type GoogleDaemon = {
  daemon: Daemon
  google: GoogleSignIn
  /** Where the pictures of the mails are. */
  pictures: PictureServers
  /** Changes what the Gmail API answers from now on (google.js says what there is). */
  gmail: (change: object) => void
  /** Plays Google in this browser; answers the other pages of Google's it was sent to. */
  browse: (context: BrowserContext) => Promise<string[]>
  /** Every file the daemon wrote, but for the plugins' own code: path and content. */
  written: () => [string, string][]
  stop: () => Promise<void>
}

/** `also`: other bundled plugins, by their folders. */
export async function googleDaemon({ also = [] }: { also?: string[] } = {}): Promise<GoogleDaemon> {
  const google = await new GoogleSignIn().start()
  const pictures = await new PictureServers().start()
  const root = mkdtempSync('/tmp/al-google-')
  const plugin = join(root, GMAIL)
  cpSync(join(ROOT, 'bundled', GMAIL), plugin, { recursive: true })
  for (const f of ['google.js', 'google.json', 'mailbox.js']) cpSync(join(STAND_IN, f), join(plugin, 'backend', f))
  for (const name of also) cpSync(join(ROOT, 'bundled', name), join(root, name), { recursive: true })
  let daemon: Daemon
  try {
    daemon = await startDaemon({
      keepStderr: true,
      plugins: {
        ...KNOBS,
        bundledRoots: [root],
        netAllow: [google.at, pictures.at],
        netNames: { 'accounts.google.com:80': google.at, 'oauth2.googleapis.com:80': google.at, [`${PictureServers.HOST}:80`]: pictures.at },
      },
    })
  } catch (e) {
    google.stop()
    pictures.stop()
    throw e
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  const answers = join(daemon.dataDir, 'versions', 'test', 'plugins', GMAIL, 'backend', 'google.json')
  const first = JSON.parse(readFileSync(answers, 'utf8'))
  return {
    daemon,
    google,
    pictures,
    gmail: (change) => writeFileSync(answers, JSON.stringify({ ...first, ...change })),
    browse: async (context) => {
      const other: string[] = []
      await context.route(/^https?:\/\/([^/]+\.)?google(apis)?\.com\//, async (route) => {
        const url = new URL(route.request().url())
        if (url.hostname !== 'accounts.google.com') {
          other.push(url.href)
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Google Cloud</title>' })
        }
        const res = await fetch(`http://${google.at}${url.pathname}${url.search}`)
        await route.fulfill({ status: res.status, contentType: 'text/html', body: await res.text() })
      })
      return other
    },
    written: () =>
      readdirSync(daemon.dataDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .filter((f) => !f.startsWith(join(daemon.dataDir, 'versions')))
        .map((f) => [f, readFileSync(f, 'latin1')]),
    stop: async () => {
      google.stop()
      pictures.stop()
      await daemon.stop()
    },
  }
}
