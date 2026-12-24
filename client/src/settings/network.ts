// What the settings pages know of the daemon's network settings, kept current while shown, and how the daemon's
// computer is called here.

import { bridge as appBridge, type Bridge } from '@agentloft/sdk/bridge.ts'
import type { NetworkInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState } from 'react'
import { useApp } from '../context.ts'

/** The daemon's network settings and state; null until read, or when it cannot say. */
export function useNetwork(): [NetworkInfo | null, (info: NetworkInfo) => void] {
  const { session } = useApp()
  const [info, setInfo] = useState<NetworkInfo | null>(null)
  useEffect(() => {
    let live = true
    let off = () => {}
    const watch = (c: typeof session.client) => {
      off()
      off = c ? c.on('network.changed', (d) => setInfo(d)) : () => {}
      if (c)
        session.call('network.get', {}).then(
          (r) => live && r.settings && setInfo(r),
          () => {},
        )
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      live = false
      off()
      stop()
    }
  }, [session])
  return [info, setInfo]
}

/** Whether this window is on the daemon's own computer, by the address it was opened at. */
export const onThisComputer = (): boolean => location.hostname === 'localhost'

/** The daemon's computer in words: the app calls its own "this computer"; a browser may be anywhere, so it always uses
 * the name. */
export function computerName(info: NetworkInfo | null, app: Bridge | null = appBridge): string {
  if (app && onThisComputer()) return 'this computer'
  return info?.computer || 'its computer'
}

/** A computer's name where a line starts: its own name stays as it is spelled. */
export const atStart = (name: string): string => name.replace(/^(this|its) /, (w) => w[0]!.toUpperCase() + w.slice(1))

/** A link that opens only on the daemon's own computer. */
export const isLocalLink = (link: string): boolean => /^http:\/\/localhost[:/]/.test(link)
