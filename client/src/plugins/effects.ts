// What a page may ask the client to do for it: open a link, copy text. Right after the person's own click it happens at
// once; otherwise the frame asks with one click ("Reviewer wants to open example.com" [Open]). A page never opens
// anything else: only web and mail links, and the client checks that itself.

import { appWindow } from '@agentloft/sdk/bridge.ts'
import { copyText } from '../ui/kit.tsx'
import type { EffectAct } from './channel.ts'

/** Where the client reaches the system; replaced in tests. */
export interface EffectDeps {
  openLink(url: string): Promise<void>
  copy(text: string): Promise<boolean>
}

export const systemEffects: EffectDeps = {
  openLink: async (url) => {
    if (appWindow) return appWindow.openLink(url)
    open(url, '_blank', 'noopener,noreferrer')
  },
  copy: copyText,
}

/** The link a page may open, as the person reads it (its host, or a mail address); null: not a web or mail link. */
export function linkShown(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol === 'mailto:') return u.pathname || null
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  return u.host
}

export type ActError = { code: 'refused'; reason: 'noGesture' | 'notAllowed' }

/**
 * Runs what a page asked. `click`: the person just acted (the client's own reading). `ask`: the frame's one-click notice;
 * true when the person pressed its button, which is a click of their own. Resolves with the error the page hears, if any.
 */
export async function runAct(act: EffectAct, click: boolean, ask: (a: EffectAct) => Promise<boolean>, deps: EffectDeps = systemEffects): Promise<ActError | null> {
  if (act.kind === 'open' && linkShown(act.url) === null) return { code: 'refused', reason: 'notAllowed' }
  if (!click && !(await ask(act))) return { code: 'refused', reason: 'noGesture' }
  if (act.kind === 'open') {
    await deps.openLink(act.url)
    return null
  }
  if (await deps.copy(act.text)) return null
  // An engine that refuses the clipboard outside its own click (WebKit after a round trip): ask, and copy in that click.
  if (click && (await ask(act)) && (await deps.copy(act.text))) return null
  return { code: 'refused', reason: 'noGesture' }
}
