// What the goal specs share: a test whose pages draw terminals as text, `aloft` run as a person runs it, and the
// state the daemon holds, read over the sdk.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { StateSnapshot } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const BIN = process.env.AGENTLOFT_BIN_DIR ?? join(ROOT, 'target', 'debug')

/** xterm draws with WebGL where it can, which leaves no text in the page. With WebGL unavailable it falls back to its
 * DOM renderer (client/src/terminal/xterm.ts), in Chromium and WebKit alike, and the screen is text a spec can read. */
export async function textTerminals(context: BrowserContext) {
  await context.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      if (kind === 'webgl' || kind === 'webgl2') return null
      return (get as (...a: unknown[]) => unknown).call(this, kind, ...rest)
    } as typeof get
  })
}

export const test = base.extend({
  context: async ({ context }, provide) => {
    await textTerminals(context)
    await provide(context)
  },
})
export { expect }

/** The environment the fixture's daemon runs with: what a person's shell on this Mac has. */
export function env(daemon: Daemon): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    AGENTLOFT_DATA_DIR: daemon.dataDir,
    HOME: daemon.home,
    SHELL: '/bin/sh',
  }
}

/** Runs `aloft` as a person in Terminal.app would: its exit code and both outputs, never rejecting. */
export function aloft(daemon: Daemon, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(join(BIN, 'aloft'), args, { env: env(daemon), timeout: 15_000 }, (e, out, err) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out, err })
    })
  })
}

export async function sync(client: Client): Promise<StateSnapshot> {
  return client.call('state.sync', {})
}

/** The visible terminal's text. */
export function screen(page: Page) {
  return page.getByRole('main').locator('.xterm-rows')
}

/** Types a line into the shown terminal. */
export async function typeLine(page: Page, line: string) {
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

/** A file's text once it exists, waiting up to 10 s. */
export async function fileText(path: string): Promise<string> {
  await expect.poll(() => existsSync(path), { message: `${path} is written`, timeout: 10_000 }).toBe(true)
  // The writer may still be writing: wait for the text to settle.
  let last = ''
  await expect
    .poll(
      () => {
        const now = readFileSync(path, 'utf8')
        const same = now === last && now !== ''
        last = now
        return same
      },
      { timeout: 10_000 },
    )
    .toBe(true)
  return last
}
