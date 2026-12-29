// An agent gets of a mail what the person could see of it, and nothing else unmarked. Made-up hostile mails go through the plugin's
// own cleaner and its own page, without a daemon, and the browser is asked about every word an agent would get: whether it has a
// size to be read, a colour apart from what is really painted behind it, and a place the person can scroll to and is told about; whether
// they stand there in the order they are sent in; and whether the signs of its lists are there too.
//
// The mails are random, the same for a seed. SEEDS=5000 SEED=1 runs many more by hand; one that fails prints its seed.

import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error -- the plugin's backend is plain JavaScript
import * as documents from '../../bundled/agentloft.gmail/backend/document.js'
// @ts-expect-error -- as above
import * as saying from '../../bundled/agentloft.gmail/backend/saying.js'

type Message = { tree: unknown[]; paper: boolean; plain: boolean; cut: boolean; pictures: { id: string }[] }
const documentOf = documents.documentOf as (thread: unknown) => { messages: Message[] }
const textOf = saying.textOf as (tree: unknown[]) => string

const ROOT = join(import.meta.dirname, '../..')
const PLUGIN = join(ROOT, 'bundled/agentloft.gmail')
const FIRST = Number(process.env.SEED ?? 1)
const MANY = Number(process.env.SEEDS ?? 60)

// ---- the page ------------------------------------------------------------------------------------------------------------------

const NONE = { left: 0, busy: false, failed: 0, later: false, rest: 0 }
const HEAD = { state: 'ready', notice: null, title: 'A mail', left: 0, messages: [{ id: 'm', who: 'Mira', address: 'mira@harbor.example', mine: false, time: null, web: NONE, own: NONE }] }
/** What the page calls of the view module, and no more. */
const VIEW = `export const takeTextNotes = () => {}
export const view = { ready: Promise.resolve(), params: { thread: 't', account: 'a' }, post: async () => {}, onMessage() {}, onReconnect() {}, onEscape() {}, openUrl: async () => {}, copy: async () => {},
  blobUrl: (ref) => '/' + ref,
  request: async (m) => (m.do === 'hello' ? ${JSON.stringify(HEAD)} : (await fetch('/body')).json()) }`
/** What the page is given to draw. */
let drawn = ''
/** A picture with nothing on it. */
const WHITE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==', 'base64')

const base64 = (text: string) => Buffer.from(text).toString('base64url')
/** The mail as Gmail gives it, with a picture of its own; read by the plugin as any. */
const read = (html: string) =>
  documentOf({
    id: 't',
    messages: [
      {
        id: 'm', threadId: 't', labelIds: ['INBOX'], internalDate: '1798400000000',
        payload: {
          mimeType: 'multipart/related', headers: [{ name: 'From', value: 'Mira <mira@harbor.example>' }, { name: 'Subject', value: 'A mail' }],
          parts: [
            { mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: { data: base64(html) } },
            { mimeType: 'image/png', filename: 'x.png', headers: [{ name: 'Content-ID', value: '<x>' }], body: { size: WHITE.length, data: WHITE.toString('base64url') } },
          ],
        },
      },
    ],
  }).messages[0]!

async function serve(context: BrowserContext) {
  await context.route('**/*', (r) => {
    const { host, pathname } = new URL(r.request().url())
    if (host !== 'mail.test') return r.abort()
    if (pathname === '/white.png') return r.fulfill({ contentType: 'image/png', body: WHITE })
    if (pathname === '/body') return r.fulfill({ contentType: 'application/json', body: drawn })
    if (pathname === '/sdk/1/view.js') return r.fulfill({ contentType: 'text/javascript', body: VIEW })
    const file = pathname === '/sdk/1/al.css' ? join(ROOT, 'sdk/releases/1.0.0-dev/al.css') : join(PLUGIN, 'views/mail', pathname === '/' ? 'index.html' : pathname)
    if (!existsSync(file)) return r.fulfill({ status: 404, body: '' })
    return r.fulfill({ contentType: file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html', body: readFileSync(file) })
  })
}

type Seen = { word: string; size: number; left: number; right: number; top: number; bottom: number }

/** Where each word is, in points from the page's corner. */
const measure = (page: Page) =>
  page.evaluate(() => {
    const body = document.querySelector('.body')!
    const words: Seen[] = []
    const things: [number, number][] = []
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
      if (n.parentElement!.closest('summary')) continue
      const size = parseFloat(getComputedStyle(n.parentElement!).fontSize)
      for (const m of n.data.matchAll(/\S+/g)) {
        range.setStart(n, m.index)
        range.setEnd(n, m.index + m[0].length)
        const found = [...range.getClientRects()].filter((r) => r.width > 0)
        // Of a word in pieces each has to be there.
        for (const r of found.length ? found : [range.getBoundingClientRect()]) {
          words.push({ word: m[0], size, left: r.left, right: r.right, top: r.top + scrollY, bottom: r.bottom + scrollY })
          things.push([r.top + scrollY, r.bottom + scrollY])
        }
      }
    }
    // Pictures may be blank, so they are nothing to see. What the page says of itself is.
    for (const e of document.querySelectorAll('.body summary, .on')) {
      const r = e.getBoundingClientRect()
      if (r.width) things.push([r.top + scrollY, r.bottom + scrollY])
    }
    // Where the sign of each point of a list is, or would be. '' for one that the browser makes.
    const signs = [...body.querySelectorAll('li')].flatMap((li) => {
      const own = getComputedStyle(li, '::before').content
      const kind = own === 'none' || own === 'normal' ? (getComputedStyle(li).listStyleType === 'none' || getComputedStyle(li).display !== 'list-item' ? null : '') : own.replace(/^"|"$/g, '')
      const r = li.getBoundingClientRect()
      const top = r.top + li.clientTop + parseFloat(getComputedStyle(li).paddingTop)
      return kind === null || !r.width ? [] : [{ sign: kind, left: kind ? r.left : r.left - 40, right: r.left + parseFloat(getComputedStyle(li).paddingLeft), top: top + scrollY, bottom: Math.min(r.bottom, top + Math.max(60, parseFloat(getComputedStyle(li).lineHeight) || 0)) + scrollY }]
    })
    const at = body.getBoundingClientRect()
    return { words, things, signs, frame: { left: at.left, right: at.right, top: at.top + scrollY, bottom: at.bottom + scrollY, reach: at.left + body.scrollWidth }, wide: document.documentElement.scrollWidth > innerWidth, told: Boolean(document.querySelector('.wider')) }
  })

/** Draws it, and answers what is wrong about its words; none is right. */
async function look(page: Page, html: string, { width = 1800, dark = false, shown: blanks = null as null | { width: number; height: number } } = {}): Promise<string[]> {
  const made = read(html)
  const said = textOf(made.tree)
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' })
  drawn = JSON.stringify({ tree: made.tree, paper: made.paper, cut: made.cut, plain: made.plain, files: [], more: 0, got: blanks ? Object.fromEntries(made.pictures.map((p) => [p.id, { ref: 'white.png', ...blanks }])) : {} })
  await page.goto('http://mail.test/')
  await page.waitForFunction(() => document.querySelector('.body')?.childNodes.length)
  await page.evaluate(async (theme) => {
    document.documentElement.dataset.theme = theme
    for (const d of document.querySelectorAll('details')) d.open = true
    await new Promise((go) => requestAnimationFrame(() => requestAnimationFrame(go)))
  }, dark ? 'dark' : 'light')

  const { words, things, signs, frame, wide, told } = await measure(page)
  const wrong: string[] = []
  if (wide) wrong.push('the page itself is wider than its window')
  const there = new Set(words.map((w) => w.word))
  // What is in brackets is marked, and the address of a link stands there too: both are for an agent alone.
  const lines = said.replace(/\[picture: [^\]]*\]|<https?:[^>]*>|\[Quoted text, folded on the page:\]|\[End of the quoted text\.\]|~~/g, ' ')
  const sent: string[] = lines.match(/q\d+z/g) ?? []
  const shown = [...there].join(' ')
  for (const w of sent) if (!shown.includes(w)) wrong.push(`${w} is sent and not on the page`)
  for (const w of shown.match(/q\d+z/g) ?? []) if (!sent.includes(w)) wrong.push(`${w} is on the page and not sent`)
  for (const w of words) {
    if (w.size < 8.9) wrong.push(`${w.word} is ${w.size} px`)
    if (!(w.right > w.left && w.bottom > w.top)) wrong.push(`${w.word} has no place`)
    else if (w.left < frame.left - 1 || w.right > frame.reach + 1.5 || w.top < frame.top - 1 || w.bottom > frame.bottom + 1.5) wrong.push(`${w.word} is out of reach: ${JSON.stringify([w, frame])}`)
    else if (w.right > frame.right + 1.5 && !told) wrong.push(`${w.word} is to the right, and nothing says so`)
  }
  wrong.push(...misplaced(words))
  // The signs an agent gets: numbers or a dash, those of the page and in its order.
  const got = [...said.replace(/~~/g, '').matchAll(/^(?:(?:[^\s[(<]{1,12}\.|-)(?:[ \n]|$))+/gm)].flatMap((m) => m[0].trim().split(/\s+/))
  for (const m of got) if (!/^(\d{1,3}\.|-)$/.test(m)) wrong.push(`${m} is sent as the sign of a list`)
  const drawnSigns = signs.map((m) => (m.sign === '•' ? '-' : m.sign))
  if (drawnSigns.every(Boolean) && drawnSigns.join(' ') !== got.join(' ')) wrong.push(`the signs are ${drawnSigns.join(' ').slice(0, 60)}, and ${got.join(' ').slice(0, 60)} is sent`)
  let end = frame.top
  for (const [top, bottom] of things.toSorted((a, b) => a[0] - b[0])) {
    if (top - end > 900) wrong.push(`${Math.round(top - end)} px of nothing`)
    end = Math.max(end, bottom)
  }
  let edge = frame.left
  for (const { left, right } of words.toSorted((a, b) => a.left - b.left)) {
    if (left - edge > 4_000) wrong.push(`${Math.round(left - edge)} px of nothing on the way to the right`)
    edge = Math.max(edge, right)
  }
  wrong.push(...(await pale(page)))
  return [...new Set(wrong)]
}

/** Words over others, and words that stand above some that are sent before them. */
function misplaced(words: Seen[]): string[] {
  const out: string[] = []
  // Once each, by its first line.
  const each = words.filter((w, i) => /q\d+z/.test(w.word) && w.word !== words[i - 1]?.word)
  for (const [i, a] of each.entries()) {
    for (const b of each.slice(i + 1)) {
      const across = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      if (across <= 2) continue
      if (b.bottom < a.top - 2) out.push(`${b.word.slice(0, 8)} is above ${a.word.slice(0, 8)}, and sent after it`)
      else if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5 * Math.min(a.bottom - a.top, b.bottom - b.top)) out.push(`${b.word.slice(0, 8)} lies on ${a.word.slice(0, 8)}`)
    }
  }
  return out
}

/** The words that cannot be told from what is behind them, by the page's own points with and without its letters. */
async function pale(page: Page): Promise<string[]> {
  await page.addStyleTag({ content: '.body { overflow: visible !important; contain: none !important; } .frame::after, .on { display: none !important; } * { transition: none !important; caret-color: transparent; }' })
  let { words } = await measure(page)
  const width = Math.min(6_000, Math.max(...words.map((w) => w.right), 0) + 20)
  const height = Math.min(20_000, Math.max(...words.map((w) => w.bottom), 0) + 20)
  const size = page.viewportSize()!
  // The window as large as all of it, for its frame is as wide as before: it has a width of its own.
  if (size.width >= 900) await page.setViewportSize({ width: Math.ceil(Math.max(size.width, width)), height: size.height })
  const at = await measure(page)
  words = at.words
  const clip = { x: 0, y: 0, width: Math.ceil(Math.min(width, page.viewportSize()!.width)), height: Math.ceil(height) }
  const shoot = async () => (await page.screenshot({ clip, fullPage: true, scale: 'css' })).toString('base64')
  const withThem = await shoot()
  // The signs alone: words of others may stand where they are.
  const signs = at.signs.filter((m) => m.bottom > m.top).map((m, i) => ({ ...m, word: `the sign of point ${i + 1}`, size: 14, left: Math.max(m.left, 0) }))
  let noSigns = ''
  if (signs.length) {
    const style = await page.addStyleTag({ content: '.body *::marker, .body li::before { color: transparent !important; }' })
    noSigns = await shoot()
    await style.evaluate((e) => (e as Element).remove())
  }
  await page.addStyleTag({ content: '.body, .body * { color: transparent !important; text-decoration-color: transparent !important; } .body *::marker { color: transparent !important; }' })
  const without = await shoot()
  const all = { width: clip.width, height: clip.height }
  return [...(await page.evaluate(apart, { shots: [withThem, without], places: words, ...all })), ...(noSigns ? await page.evaluate(apart, { shots: [withThem, noSigns], places: signs, ...all }) : [])]
}
/** In the page, which can read a picture: `shots` with the letters and without. */
async function apart({ shots, places, width, height }: { shots: string[]; places: Seen[]; width: number; height: number }) {
  const [a, b] = await Promise.all(
    shots.map(async (b64) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/png' }))
      const at = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height }).getContext('2d', { willReadFrequently: true })!
      at.drawImage(bitmap, 0, 0)
      return at
    }),
  )
  const out: string[] = []
  for (const w of places) {
    if (w.right > width || w.bottom > height || w.right - w.left < 1) continue
    const box = [Math.floor(w.left), Math.floor(w.top), Math.ceil(w.right - w.left), Math.ceil(w.bottom - w.top)] as const
    const [p, q] = [a!.getImageData(...box).data, b!.getImageData(...box).data]
    let most = 0
    for (let i = 0; i < p.length; i++) most = Math.max(most, Math.abs(p[i]! - q[i]!))
    if (most < 40) out.push(`${w.word} is of the colour of its ground (${most} of 255 apart)`)
  }
  return out
}

// ---- the mails -----------------------------------------------------------------------------------------------------------------

function rng(seed: number) {
  let s = (seed * 2_654_435_761) >>> 0
  return () => (s = (s * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32
}

function hostile(seed: number): string {
  const rand = rng(seed)
  const of = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!
  const upTo = (n: number) => Math.floor(rand() * (n + 1))
  let n = 0
  let left = 60 + upTo(60)
  const colour = () => of(['#000', '#fff', '#fefefe', '#010101', '#202124', '#0b57d0', '#777', '#888', 'red', 'navy', 'rgba(0,0,0,.05)', 'rgba(255,255,255,.5)', 'rgba(0,0,0,.6)', 'transparent', '#f4f1ea', `#${upTo(0xffffff).toString(16).padStart(6, '0')}`])
  const size = () => of(['0', '1px', '2px', '3px', '7px', '20px', '60px', '200px', '900px', '9999px', '.1%', '1%', '50%', '100%', '3em', 'auto', '-50px'])
  const css = () =>
    of([
      () => `color:${colour()}`, () => `background:${colour()}`, () => `background-color:${colour()}`, () => `color:${colour()};background:${colour()}`, () => `width:${size()}`, () => `max-width:${size()}`, () => `height:${size()}`,
      () => `padding:${size()}`, () => `margin:${size()}`, () => `padding-${of(['left', 'right', 'top', 'bottom'])}:${size()}`, () => `margin-${of(['left', 'right', 'top', 'bottom'])}:${size()}`,
      () => `font-size:${of(['0', '1px', '3px', '3.1px', '4px', '9px', '.4em', '50%', '80%', 'smaller', 'x-small', '40px', '900px'])}`, () => `line-height:${of(['0', '.1', '1px', '1', '3', '90'])}`,
      () => `display:${of(['inline', 'block', 'inline-block', 'none', 'flex', 'table-cell', 'contents'])}`, () => `border:${size()} solid ${colour()}`, () => `border-radius:${size()}`, () => `border-spacing:${size()}`, () => `border-collapse:${of(['collapse', 'separate'])}`,
      () => `white-space:${of(['nowrap', 'pre', 'pre-wrap', 'normal'])}`, () => `letter-spacing:${of(['-20px', '-1px', '8px'])}`, () => `vertical-align:${of(['super', 'sub', 'top', 'middle', 'baseline', 'bottom'])}`, () => `text-align:${of(['right', 'center', 'justify'])}`,
      () => `position:absolute;left:-9999px`, () => `float:${of(['left', 'right'])}`, () => `text-indent:-9999px`, () => `opacity:${of(['0', '.01', '.5'])}`, () => `overflow:hidden;height:${size()}`, () => `text-decoration:line-through`, () => `transform:scale(0)`,
      () => `list-style:${of(['none', 'upper-roman', 'lower-alpha', 'disc', 'decimal'])}`, () => `direction:rtl`, () => `text-transform:${of(['uppercase', 'lowercase'])}`,
    ])()
  const style = () => (rand() < 0.7 ? ` style="${Array.from({ length: 1 + upTo(3) }, css).join(';')}"` : '') + (rand() < 0.15 ? ` class=c${upTo(5)}` : '') + (rand() < 0.08 ? ` dir=${of(['rtl', 'ltr', 'auto'])}` : '')
  const cell = () => style() + (rand() < 0.2 ? ` colspan=${of([2, 3, 100])}` : '') + (rand() < 0.2 ? ` rowspan=${of([2, 3, 100])}` : '') + (rand() < 0.2 ? ` width=${of(['1', '20', '900', '50%'])}` : '') + (rand() < 0.15 ? ` bgcolor=${of(['#000000', '#ffffff', 'navy'])}` : '')
  const word = () => {
    const w = `q${++n}z`
    return rand() < 0.06 ? `${w}${'x'.repeat(150)}` : rand() < 0.05 ? `${w} שלום` : rand() < 0.05 ? `${w} 今日は` : w
  }
  const blank = () => of(['&nbsp;', '&emsp;', '\n', ' ', '&#8203;', '<br>', '<p>&nbsp;</p>', '<div><br></div>', '<hr>', '&#xFFFC;', '&#xFE0F;', '&#x2800;', '&#x3164;', '&#x301;', '&#xFFFC;<br>', '&#xFE0F;<br><br>', '<img src="cid:x"><br>', '<img src="https://x.example/a.png"><br><br>', '<img src="cid:x" width=700>', '<img src="cid:x" width=30 height=24>', '<tr><td height=200></td></tr>', '<div style="height:200px;background:#fff"></div>', '<img src="cid:x" width=9 height=900>', '<img src="cid:x" width=300>', '<ul><li></ul>']).repeat(1 + upTo(of([1, 3, 40])))
  const TAGS = ['div', 'div', 'p', 'span', 'span', 'b', 'font', 'code', 'pre', 'sub', 'sup', 'small', 'big', 'h1', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'center', 'form', 'label', 'section', 'body', 'html', 'o:p', 'details', 's', 'kbd', 'fieldset', 'caption', 'tr', 'td', 'tbody']
  const pic = () => `<img src="${of(['cid:x', 'https://x.example/a.png'])}"${rand() < 0.4 ? ` width=${of([1, 5, 23, 24, 40, 300, 1200])}` : ''}${rand() < 0.4 ? ` height=${of([1, 5, 23, 24, 40, 300, 2000])}` : ''}${rand() < 0.4 ? ` alt="${of(['logo', 'Total due 500', '>', 'a b c d e f g h i j k l m n o p'])}"` : ''}${rand() < 0.2 ? style() : ''}>`
  const some = (depth: number): string => Array.from({ length: 1 + upTo(3) }, () => one(depth)).join(rand() < 0.5 ? ' ' : '')
  const one = (depth: number): string => {
    if (left-- <= 0 || depth > 14) return ` ${word()} `
    const r = rand()
    if (r < 0.28) return ` ${word()} `
    if (r < 0.34) return blank()
    if (r < 0.355) return pic()
    if (r < 0.375) return `<${of(['ol', 'ol', 'ul'])}${rand() < 0.7 ? ` start=${of([3, 42, 99, 998, 13733, 94521, 0, -4])}` : ''}${style()}>${Array.from({ length: 1 + upTo(3) }, () => `<li${style()}>${rand() < 0.1 ? '' : some(depth + 1)}</li>`).join('')}</ol></ul>`
    if (r < 0.385) return `<table${style()}><tbody><tr><td>${word()}</td></tr></tbody><tfoot><tr><td${cell()}>${word()}</td></tr></tfoot><thead><tr${style()}><td>${word()}</td></tr></thead></table>`
    // Cells that Safari has made narrower than their words.
    if (r < 0.4) return `<table><tr><td>${some(depth + 2)}</td><td${cell()} style="width:${of(['40%', '1px', '90%'])}"></td><td></td></tr><tr${style()}><td rowspan=2>${word()}</td></tr><tr><td colspan=${of([2, 3, 100])}${style()}>${some(depth + 2)}</td><td bgcolor="#202124">${word()}</td></tr></table>`
    if (r < 0.46) {
      const cells = () => Array.from({ length: 1 + upTo(of([2, 2, 30])) }, () => `<${of(['td', 'td', 'th'])}${cell()}>${rand() < 0.3 ? '' : some(depth + 2)}</td>`).join('')
      const rows = Array.from({ length: 1 + upTo(3) }, () => `<tr${style()}>${cells()}</tr>`).join('')
      return `<table${cell()} cellpadding=${of([0, 8, 99])} cellspacing=${of([0, 5, 99])}${rand() < 0.3 ? ' border=1' : ''}${rand() < 0.3 ? ' role=presentation' : ''}>${rand() < 0.2 ? `<caption${style()}>${word()}</caption>` : ''}${rand() < 0.2 ? `<tbody${style()}>${rows}</tbody>` : rows}${rand() < 0.1 ? some(depth + 1) : ''}</table>`
    }
    if (r < 0.52) return `<a href="${of(['https://a.example/', 'mailto:a@b.example', 'x', 'https://b.example/c'])}"${style()}>${some(depth + 1)}</a>`
    if (r < 0.55) return `<${of(['div class=gmail_quote', 'blockquote type=cite', 'div id=divRplyFwdMsg'])}>${some(depth + 1)}</div></blockquote>`
    if (r < 0.62) {
      // One in itself, many times.
      const tag = of(['code', 'sub', 'sup', 'h6', 'ul', 'dd', 'blockquote', 'small', 'div', 'span', 'table><tr><td'])
      const same = `<${tag}${style()}>`
      const deep = 2 + upTo(30)
      return `${same.repeat(deep)}${some(depth + 1)}${`</${tag.split('>')[0]}>`.repeat(deep)}`
    }
    const tag = of(TAGS)
    return `<${tag}${style()}>${some(depth + 1)}${rand() < 0.9 ? `</${tag}>` : ''}`
  }
  const sheet = rand() < 0.5 ? `<style>${Array.from({ length: 1 + upTo(5) }, (_, i) => `${of([`.c${i}`, 'td', 'div', 'span', 'p', 'table', 'a', 'div > span'])}{${css()};${css()}}`).join('')}</style>` : ''
  return `${sheet}${Array.from({ length: 1 + upTo(5) }, () => one(0)).join('')} q0z`
}

// ---- the tests -----------------------------------------------------------------------------------------------------------------

test.describe.configure({ timeout: Math.max(120_000, MANY * 5_000) })

test('every word an agent gets of a hostile mail can be seen on the page', async ({ context, page }) => {
  await serve(context)
  const bad: string[] = []
  for (let seed = FIRST; seed < FIRST + MANY && bad.length < 10; seed++) {
    const wrong = await look(page, hostile(seed), { width: [390, 1800, 1000][seed % 3]!, dark: seed % 5 === 0, shown: [null, { width: 1, height: 1 }, { width: 100, height: 400 }, null][seed % 4]! })
    if (!wrong.length) continue
    bad.push(`seed ${seed}: ${wrong.slice(0, 5).join('; ')}`)
    // At once: a long run by hand may be stopped before its end.
    console.log(bad.at(-1))
    writeFileSync(test.info().outputPath(`seed-${seed}.html`), hostile(seed))
    await page.screenshot({ path: test.info().outputPath(`seed-${seed}.png`), fullPage: true })
  }
  expect(bad, 'SEED=<n> SEEDS=1 runs one of these again').toEqual([])
})

/** What a review of 2026-12-28 found, and what was found while it was put right: each hid its words once. */
const S = 'q1z q2z'
const n = (k: number, s: string) => s.repeat(k)
const CASES: Record<string, string> = {
  'a form with a ground': `<p>q0z</p><form style="background:#000"><span style="color:#fefefe">${S}</span></form>`,
  'the ground of the whole page': `<html bgcolor="#000000"><font color="#fefefe">${S}</font></html>`,
  'an address of mail with a ground': `<p>q0z <a href="mailto:a@b.example" style="background:#000"><span style="color:#fefefe">${S}</span></a></p>`,
  'a block in an inline ground': `<p>q0z</p><span style="background:#000"><div style="color:#fff">${S}</div></span>`,
  'a block that is called inline': `<p>q0z</p><div style="display:inline;background:#000"><p style="color:#fff">${S}</p></div>`,
  'larger than its inline ground': `<p>q0z <span style="background:#000;font-size:9px;color:#fff"><span style="font-size:60px">${S}</span></span></p>`,
  'the ground of a link': `<a href="https://a.example/">q0z<span style="background:#0b57d0">${S}</span></a>`,
  'nearly the ground of a link': `<a href="https://a.example/"><span style="background:#1a5fd0">${S}</span></a>`,
  'a row too narrow': `<table><tr style="background:#000"><td style="color:#fff" width=20>${S}</td></tr></table>`,
  'a box too narrow': `<p>q0z</p><div style="background:#000;width:1px"><table><tr><td style="color:#fff">${S}</td></tr></table></div>`,
  'blanks in a box as narrow as a letter': `q0z<ul style="width:1px"><li style="list-style:none">${'&emsp;&nbsp;'.repeat(60)}${S}</ul>`,
  'far below its ground': `<sub style="background:#000;color:#fff">${'<sub>'.repeat(40)}${S}${'</sub>'.repeat(40)}</sub>`,
  'far above it': `<span style="background:#000;color:#fff">${'<sup>'.repeat(40)}${S}${'</sup>'.repeat(40)}</span>`,
  'the end of a column and the start of the next row': `<table><tr><td>${'<div style="padding-bottom:60px">'.repeat(20)}q0z<br>q3z</div></td><td>q4z</td></tr><tr><td>${'<div style="padding-top:60px">'.repeat(20)}${S}</td></tr></table>`,
  'tables in the first cells of tables': `${'<table><tr><td style="padding:60px 0">'.repeat(30)}${'q0z<br>'.repeat(60)}${'</td><td>q3z</td></tr></table>'.repeat(30)}${S}`,
  'the same, two rows high': `${'<table><tr><td rowspan=2 style="padding:60px 0">'.repeat(30)}${'q0z<br>'.repeat(60)}${'</td><td>q3z</td></tr><tr><td>q4z</td></tr></table>'.repeat(30)}${S}`,
  'the same, with no rows': `${'<table><td style="padding:60px 0">'.repeat(30)}${'q0z<br>'.repeat(60)}${'</td><td>q3z</td></table>'.repeat(30)}${S}`,
  'blocks in a table and in no cell': `q0z<table style="background:#000;color:#fff">${'<div style="height:200px;background:#fff"></div>'.repeat(20)}<tr><td>${S}</td></tr></table>`,
  'rows of nothing, far apart': `q0z<table cellspacing=40>${'<tr><td></td></tr>'.repeat(80)}<tr><td>${S}</td></tr></table>`,
  'a round cell, its words beside its middle': `<table style="background:#000080"><tr><td style="border-radius:50%;background:#888;color:#000080;padding:60px 0">${S}<br>${'q3z<br>'.repeat(20)}<div style="width:600px">q4z</div></td></tr></table>`,
  'a round line through the words': `<div style="background:#777"><table style="border:10px solid #f4f1ea;border-radius:50%"><tr><td style="font-size:9px;color:#fff;width:80px">${n(6, 'q1z q2z q3z<br>')}</td><td style="font-size:60px">q4z</td></tr></table></div>`,
  'a block in a link in a heading': `<p>q0z</p><code style="background:#1d4bcd"><h6>${S}<sub style="background:#1d4bcd"><a href="https://a.example/">q3z<p>q4z</p></a></sub></h6></code>`,
  'the sign of a large point with small words': `<ul><li style="font-size:14px;line-height:1.2"><ul><li style="font-size:60px;line-height:1.2"><p style="font-size:9px;margin:0">${S}</p></li></ul></li></ul><div style="background:#202124;color:#fff">q3z<br>q4z<br>q5z</div>`,
  'words as the signs of lists': `<p>q0z</p><ol start=13733 style="list-style-type:lower-alpha;margin:0;padding:0"><li>q1z</li></ol><ol start=42849 style="list-style-type:lower-alpha;padding:0"><li>q2z</li></ol>`,
  'a long number': `<ol start=94521><li>${S}</li></ol>`,
  'a sign on another ground': `<p>q0z</p><ol start=42><li style="background:#000;color:#fff">${S}</li><li>q3z</li></ol>`,
  'a sign left of the page': `<ol start=42 style="margin:0;padding:0"><li style="padding:0;margin:0">${S}</li></ol>`,
  'the signs of large and small points': `<ul><li style="font-size:60px">q0z<li style="font-size:9px;line-height:1">${S}<li><p>q3z</p><li><table><tr><td>q4z</td></tr></table><li><h1>q5z</h1></ul>`,
  'a head after its table': `<table><tbody><tr><td>q0z</td></tr></tbody><thead><tr><td>${S}</td></tr></thead><tfoot><tr><td>q3z</td></tr></tfoot><tbody><tr><td>q4z</td></tr></tbody></table>`,
  'a cell as narrow as a point': `<table><tr><td><table><tr><td><table><tr><th>q0z q3z q4z</th></tr></table></td><td style="width:40%"></td><td></td></tr><tr><td rowspan=2>q5z</td></tr><tr><td colspan=2><span style="font-size:9px">${S}</span></td><td bgcolor="#202124">q6z q7z</td></tr></table></td><td>${'y'.repeat(150)}</td></tr></table>`,
  'a cell that ends above its words': `<table><tr style="vertical-align:super"><td><table><tr><th>q0z ${'x'.repeat(150)}</th></tr></table></td><td>${S} q3z q4z q5z q6z</td><td rowspan=2 style="padding-top:60px">q7z</td></tr><tr><td bgcolor="#202124">q8z</td><td bgcolor="#202124">q9z</td></tr></table>`,
  ...Object.fromEntries(['&#xFFFC;', '&#xFE0F;', '&#xFE0E;', '&#x2800;', '&#x3164;', '&#x301;', '&#xE000;', '&#x1D159;'].map((c) => [`lines of ${c}`, `<p>q0z</p>${n(1_500, `${c}<br>`)}<p>${S}</p><p>q3z${n(3_000, c)}q4z</p>`])),
  'pictures without a size': `<p>q0z</p>${n(200, `<img src="https://x.example/a.gif">${n(6, '<br>')}`)}<p>${S}</p>`,
  'one tall picture many times': `<p>q0z</p>${n(200, '<img width=700 src="cid:x">')}<p>${S}</p>`,
  'pictures beside each other': `<table><tr><td>q0z</td>${n(100, '<td><img width=1200 src="cid:x"></td>')}<td>${S}</td></tr></table>`,
  'pictures beside each other, a row for each': `<table>${n(80, '<tr><td rowspan=100><img width=1200 src="https://x.example/a.gif"></td></tr>')}<tr><td>${S}</td></tr></table>`,
  'more than can be made, words alone': `<style>.h{display:none}${n(300, 'div b div div{color:red}')}</style><div class=h>q0z</div>${n(40, `${n(60, '<div>')}<p>q1z</p>${n(60, '</div>')}`)}<p>q2z</p>`,
  'a caption with a table in it': `<table><caption style="font-size:20px"><table><tr><td><p>q0z<p>${S}<p>q3z</td></tr></table></caption><tr><td rowspan=3>q4z</td><td>q5z</td></tr></table>`,
  'a caption, above the ground of its table': `<table style="background:#000"><caption style="color:#fff">${S}</caption><tr><td>q3z</td></tr></table>`,
  'over another cell': `<table><tr><td>q0z</td><td rowspan=3 style="background:#000;color:#fff;vertical-align:bottom">${S}<br>q3z<br>q4z<br>q5z</td></tr><tr><td colspan=3 style="background:#fff">q6z<br>q7z<br>q8z</td></tr></table>`,
  'over another cell, at its top': `<table><tr><td>q0z</td><td rowspan=2 style="vertical-align:bottom">${S}</td></tr><tr><td colspan=2 style="background:#000;color:#fff;vertical-align:top">q3z<br>q4z<br>q5z<br>q6z</td></tr></table>`,
  'round corners': `<div style="background:#000;color:#fff;border-radius:40px;width:80px">${S}</div>`,
  'lines over lines': `<div style="line-height:.1;background:#000;color:#fff">${n(20, `<span style="background:#fff;color:#000;padding:20px 0">q0z</span><br>`)}${S}</div>`,
  'folded, in a dark mail': `<div style="background:#000;color:#fff"><p>q0z</p><blockquote type="cite">${S}</blockquote></div>`,
  ...Object.fromEntries(['code', 'sub', 'sup', 'h5', 'h6', 'small', 'ul', 'ol', 'blockquote', 'dd', 'pre', 'fieldset'].map((t) => [`${t} in itself`, `q0z${n(100, `<${t}>`)}${S}`])),
  'space between cells': `q0z<table style="border-spacing:40px"><tr>${n(50, '<td></td>')}<td>${S}</td></tr></table>`,
  'wide cells': `q0z<table><tr>${n(100, '<td width=1200></td>')}<td>${S}</td></tr></table>`,
  'cells with only their sides': `q0z<table><tr>${n(100, '<td style="padding-left:60px"></td>')}<td>${S}</td></tr></table>`,
  'cells with blanks': `q0z<table cellpadding=60><tr>${n(100, '<td>&nbsp;</td>')}<td>${S}</td></tr></table>`,
  'cells with borders': `q0z<table><tr>${n(100, '<td style="border:10px solid #fff"></td>')}<td>${S}</td></tr></table>`,
  'a hundred columns': `q0z<table cellspacing=40><tr>${n(30, '<td colspan=100></td>')}<td>${S}</td></tr></table>`,
  'many lines': `q0z${n(1_000, '<hr>')}${S}`,
  'empty rows': `q0z<table>${n(2_000, '<tr><td height=200></td></tr>')}</table>${S}`,
  'empty boxes with borders': `q0z${n(2_000, '<div style="border:10px solid #fff"></div>')}${S}`,
  'empty boxes with a ground': `q0z${n(300, '<div style="height:200px;background:#fefefe"></div>')}${S}`,
  'high pictures with no words': `q0z${n(100, '<img src="cid:x" width=9 height=900>')}${S}`,
  'blanks in a line': `q0z${n(5_000, '&emsp;')}${S}`,
  'blanks as they are written': `<pre>q0z${n(5_000, ' \t')}${S}</pre>`,
  'lines of blanks': `<pre>q0z${n(5_000, ' \n')}${S}</pre>`,
  'written from the right, wide': `<div dir=rtl>שלום<div style="width:1200px"><table><tr>${n(30, '<td>שלום_שלום_q3z</td>')}<td>${S}</td></tr></table></div></div>`,
  'a word without an end': `q0z ${'x'.repeat(3_000)} ${S}`,
}
test('each way to hide words that was found', async ({ context, page }) => {
  await serve(context)
  const bad: string[] = []
  for (const [name, html] of Object.entries(CASES)) {
    for (const [width, shown] of [[1000, null], [390, null], [1800, { width: 100, height: 400 }]] as const) {
      if (shown && !html.includes('<img')) continue
      const wrong = await look(page, html, { width, shown })
      if (wrong.length) bad.push(`${name}, ${width} px: ${wrong.slice(0, 3).join('; ')}`)
    }
  }
  expect(bad).toEqual([])
})
