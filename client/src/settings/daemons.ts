// The daemons the desktop app connects to, kept current while shown; null in a browser, and in an app older than this
// page.

import { appWindow, type AppWindow, type DaemonRow } from '@agentloft/sdk/bridge.ts'
import { useEffect, useState } from 'react'

export function useDaemons(app: AppWindow | null = appWindow): DaemonRow[] | null {
  const [rows, setRows] = useState<DaemonRow[] | null>(null)
  useEffect(() => {
    if (!app?.daemons || !app.onDaemons) return
    let live = true
    const off = app.onDaemons(setRows)
    app.daemons().then(
      (r) => live && setRows(r),
      () => {},
    )
    return () => {
      live = false
      off()
    }
  }, [app])
  return rows
}
