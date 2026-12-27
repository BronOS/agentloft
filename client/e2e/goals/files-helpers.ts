// What the goals about files share: the Files panel, its menus, the page that shows a file, and a path in a terminal's text.

import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect } from './helpers.ts'

/** The page of the Files panel. */
export const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
export const row = (page: Page, name: string) => side(page).getByRole('tree').getByRole('treeitem', { name, exact: true })
/** The page that shows the file in front. */
export const shown = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame()
/** The text in the editor. */
export const text = (page: Page) => shown(page).getByRole('textbox', { name: /: text$/ })
/** The file in front, core's bar over it included. */
export const pane = (page: Page) => page.getByRole('main').locator('.file')

/** What the window tells the person in a moment's words. */
export const said = (page: Page) => page.locator('.toasts:not(.pnotices)')
/** All that is in a folder of the disk, at any depth. */
export const all = (folder: string) => (readdirSync(folder, { recursive: true }) as string[]).toSorted()

/** What `start` makes the browser save: its name, and where the copy of it in `folder` is. */
export async function savedIn(folder: string, page: Page, start: () => Promise<void>): Promise<{ name: string; path: string }> {
  const [download] = await Promise.all([page.waitForEvent('download'), start()])
  const path = join(folder, `down-${randomUUID()}`)
  await download.saveAs(path)
  return { name: download.suggestedFilename(), path }
}

/** Does `verb` of the menu a right click on `name` opens, once an earlier menu is gone. */
export async function choose(page: Page, name: string, verb: string | RegExp) {
  await expect(side(page).getByRole('menu')).toHaveCount(0)
  await row(page, name).click({ button: 'right' })
  await side(page).getByRole('menuitem', { name: verb, exact: true }).click()
}

/** Where `words` are drawn, on the last row that has them. What is typed in these tests never has them itself: that line goes
 * with `clear`, under the pointer. */
export async function spot(page: Page, words: string): Promise<{ x: number; y: number }> {
  const find = () =>
    page.evaluate((what) => {
      for (const line of [...document.querySelectorAll('main .xterm-rows > div')].toReversed()) {
        const first = (line.textContent ?? '').lastIndexOf(what)
        if (first < 0) continue
        const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
        let left = first + Math.floor(what.length / 2)
        for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
          if (left < t.length) {
            const r = document.createRange()
            r.setStart(t, left)
            r.setEnd(t, left + 1)
            const b = r.getBoundingClientRect()
            return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
          }
          left -= t.length
        }
      }
      return null
    }, words)
  await expect.poll(find).not.toBeNull()
  return (await find())!
}
