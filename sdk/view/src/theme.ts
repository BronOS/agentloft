// The theme on the page's root: the fragment's theme and scheme at once (so `/theme/theme.css` paints the right
// colours from the first frame), then the resolved colours as `--al-*` variables once the window sends them.

import type { ViewTheme } from './types.ts'

export interface Root {
  setAttribute(name: string, value: string): void
  readonly style: { setProperty(name: string, value: string): void }
}

const NAME = /^[a-z][a-z0-9-]*$/

/** The fragment `#al=<nonce>.<theme>.<scheme>`; `null` when the page was not opened by a window. */
export function fragment(hash: string): { nonce: string; theme: string; scheme: 'light' | 'dark' } | null {
  const m = /^#al=([A-Za-z0-9_-]+)\.([a-z][a-z0-9-]*)\.(light|dark)$/.exec(hash)
  return m ? { nonce: m[1]!, theme: m[2]!, scheme: m[3] as 'light' | 'dark' } : null
}

export function applyNames(root: Root, theme: string, scheme: string): void {
  if (NAME.test(theme)) root.setAttribute('data-theme', theme)
  if (scheme === 'light' || scheme === 'dark') root.setAttribute('data-scheme', scheme)
}

export function apply(root: Root, theme: ViewTheme): void {
  applyNames(root, theme.name, theme.scheme)
  for (const [key, value] of Object.entries(theme.colors)) {
    if (NAME.test(key) && typeof value === 'string') root.style.setProperty(`--al-${key}`, value)
  }
  root.style.setProperty('--al-font-mono', theme.mono.family)
  root.style.setProperty('--al-mono-size', `${theme.mono.size}px`)
}
