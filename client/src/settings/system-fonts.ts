// The monospace fonts installed on the daemon's computer, for the terminal font menu. Asked once per visit to the
// Appearance page: a font installed meanwhile shows up next time.

import { useEffect, useState } from 'react'
import type { Session } from '../session/session.ts'

/** Still asking, the families, or why they could not be listed. */
export type Fonts = { state: 'loading' } | { state: 'ready'; families: string[] } | { state: 'failed' }

// TODO(system.fonts): call the typed method once the protocol has it; until then the call goes through untyped.
type Untyped = (method: string, params: object) => Promise<{ families: string[] }>

export function listFonts(session: Pick<Session, 'call'>): Promise<string[]> {
  return (session.call as unknown as Untyped)('system.fonts', {}).then((r) => r.families)
}

/** Asks once connected (the page may open before the connection does), and again after a reconnect that follows
 * a failure. */
export function useSystemFonts(session: Pick<Session, 'call' | 'client' | 'onClient'>): Fonts {
  const [fonts, setFonts] = useState<Fonts>({ state: 'loading' })
  useEffect(() => {
    let live = true
    let have = false
    const ask = () => {
      if (have) return
      listFonts(session).then(
        (families) => {
          have = true
          if (live) setFonts({ state: 'ready', families })
        },
        () => live && setFonts({ state: 'failed' }),
      )
    }
    if (session.client) ask()
    const off = session.onClient((c) => {
      if (c) ask()
    })
    return () => {
      live = false
      off()
    }
  }, [session])
  return fonts
}
