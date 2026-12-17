// @vitest-environment node
// Checks on the built client (the `test` script builds first): what the daemon embeds and serves.

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const html = readFileSync(`${dist}index.html`, 'utf8')

describe('dist', () => {
  it('has no inline script, no inline handler and no inline style element (CSP: scripts from files only)', () => {
    for (const tag of html.match(/<script\b[^>]*>/g) ?? []) expect(tag).toMatch(/\bsrc="/)
    expect(html).not.toMatch(/<script\b[^>]*>[^<\s]/)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    expect(html).not.toMatch(/<style\b/)
  })

  it('links the stable files the daemon serves before any script', () => {
    for (const f of ['boot.js', 'theme/al.css', 'theme/theme.css']) {
      expect(html).toContain(`"/${f}"`)
      expect(readFileSync(`${dist}${f}`, 'utf8').length).toBeGreaterThan(0)
    }
  })

  it('keeps al.css verbatim, so plugins later load the same file', () => {
    const source = readFileSync(fileURLToPath(new URL('../theme/al.css', import.meta.url)), 'utf8')
    expect(readFileSync(`${dist}theme/al.css`, 'utf8')).toBe(source)
  })

  it('the fonts ship with their licences', () => {
    const fonts = fileURLToPath(new URL('../theme/fonts/', import.meta.url))
    const files = ['InterVariable.woff2', 'JetBrainsMono-Regular.woff2', 'JetBrainsMono-Bold.woff2', 'JetBrainsMono-Italic.woff2', 'OFL-Inter.txt', 'OFL-JetBrainsMono.txt']
    for (const f of files) expect(readFileSync(`${dist}theme/fonts/${f}`).equals(readFileSync(`${fonts}${f}`)), f).toBe(true)
    // The mock-ups use the same stylesheet, byte for byte, and reach the same font files.
    const ux = fileURLToPath(new URL('../../docs/ux/system/', import.meta.url))
    expect(readFileSync(`${ux}al.css`, 'utf8')).toBe(readFileSync(`${dist}theme/al.css`, 'utf8'))
    expect(realpathSync(`${ux}fonts`)).toBe(realpathSync(fonts))
  })

  it('preloads the two regular faces the stylesheet names, from the same place', () => {
    const css = readFileSync(`${dist}theme/al.css`, 'utf8')
    for (const f of ['InterVariable.woff2', 'JetBrainsMono-Regular.woff2']) {
      expect(css).toContain(`url('fonts/${f}')`)
      expect(html).toMatch(new RegExp(`<link rel="preload" href="/theme/fonts/${f}" as="font" type="font/woff2" crossorigin\\s*>`))
    }
  })

  it('keeps the main chunk at 300 kB gzip or less', () => {
    const entry = html.match(/<script type="module"[^>]*src="\/(assets\/[^"]+\.js)"/)?.[1]
    expect(entry, 'the entry script').toBeDefined()
    const kb = gzipSync(readFileSync(`${dist}${entry}`)).length / 1024
    expect(kb).toBeLessThanOrEqual(300)
    // The fonts are files of their own, never inlined into it.
    expect(readFileSync(`${dist}${entry}`, 'utf8')).not.toMatch(/font\/woff2|data:font/)
  })

  it('puts every other file under assets/ with a hash in its name', () => {
    for (const f of readdirSync(`${dist}assets`)) expect(f).toMatch(/-[A-Za-z0-9_-]{8}\.(js|css|woff2?|svg|png)$/)
  })
})
