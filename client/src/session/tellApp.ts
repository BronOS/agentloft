// In a window of the desktop app on another computer's daemon: the app has no key there, so the page tells it how that
// daemon is, for the project menu and the list of daemons in the app's other windows.

import type { DaemonReport, RemoteWindow } from '@agentloft/sdk/bridge.ts'
import { PROTOCOL_VERSION } from '@agentloft/sdk/protocol.gen.ts'
import { needsYou, openProjects } from '../main/tabs.ts'
import type { Session, View } from './session.ts'

/** What the page says now; null while it does not know yet. */
export function reportOf(view: View, computer: string): DaemonReport | null {
  if (view.status.kind === 'signedOut') return { kind: 'notAllowed' }
  if (view.status.kind === 'reconnecting' || view.status.kind === 'stopped') return { kind: 'away' }
  const m = view.model
  if (view.status.kind !== 'live' || !m) return null
  const me = m.me.kind === 'owner' ? m.me.device : null
  return {
    kind: 'here',
    computer,
    needs: Object.values(m.tabs).flat().filter((t) => needsYou(t)).length,
    projects: openProjects(m).length,
    protocol: PROTOCOL_VERSION,
    newClients: (m.access?.devices ?? []).filter((d) => d.announced && d.id !== me).map((d) => ({ id: d.id, name: d.name })),
  }
}

export function tellApp(session: Session, app: RemoteWindow): void {
  let computer = ''
  let last = ''
  const tell = () => {
    const r = reportOf(session.view, computer)
    const text = JSON.stringify(r)
    if (!r || text === last) return
    last = text
    app.report(r).catch(() => {
      last = ''
    })
  }
  session.subscribe(tell)
  session.onClient((c) => {
    if (!c) return
    c.call('network.get', {}).then(
      (n) => {
        computer = n.computer
        tell()
      },
      () => {},
    )
  })
  // The app forgets this daemon: this client gives up its access, and the connection ends with it.
  app.onLeave(() => {
    const me = session.view.model?.me
    if (me?.kind === 'owner') session.call('access.removeDevice', { device: me.device }).catch(() => {})
  })
}
