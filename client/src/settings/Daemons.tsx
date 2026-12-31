// Settings › This app › Daemons (the desktop app only): the daemons it connects to. The app keeps the list; connecting
// and installing happen on pages of its own, which this one can only open.

import { appWindow, type AppWindow, type DaemonRow } from '@agentloft/sdk/bridge.ts'
import { why } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { useDaemons } from './daemons.ts'
import './network.css'
import { Head } from './parts.tsx'

const projects = (n: number) => `${n} project${n === 1 ? '' : 's'}`

/** What a row says under the name. */
export function daemonLine(d: DaemonRow): string {
  if (d.state === 'none') return 'No daemon installed'
  const state = d.state === 'away' ? 'not answering' : d.state === 'notAllowed' ? 'does not allow this app any more' : d.state === 'asks' ? 'needs you to sign in again' : d.id === 'here' ? 'running' : 'connected'
  const version = d.update ? `version ${d.update.was}, older than this app` : d.version ? `${d.version} than this app` : null
  return [d.id === 'here' ? null : d.url, state, d.state === 'answering' ? projects(d.projects) : null, version].filter(Boolean).join(' · ')
}

const run = (p: Promise<void> | undefined) => void p?.catch((e: unknown) => toast(why(e), { error: true }))

export function Daemons({ app = appWindow }: { app?: AppWindow | null }) {
  const rows = useDaemons(app)
  return (
    <>
      <Head title="Daemons" sub="The daemons this app connects to. Each project window belongs to one of them." />
      <ul className="al-set-card daemons" aria-label="Daemons">
        {(rows ?? []).map((d) => (
          <li key={d.id} className="dev-row">
            <Icon name={d.id === 'here' ? 'window' : 'server'} />
            <div className="t">
              <b>{d.name}</b>
              <small>{daemonLine(d)}</small>
            </div>
            {d.state === 'none' ? (
              <button type="button" className="al-small" onClick={() => run(app?.appPage?.('install'))}>
                Install…
              </button>
            ) : d.current ? (
              <small>This window</small>
            ) : d.state === 'notAllowed' ? (
              <button type="button" className="al-small" onClick={() => run(app?.appPage?.('connect'))}>
                Connect…
              </button>
            ) : (
              <button type="button" className="al-small" aria-label={`Open ${d.name}`} onClick={() => run(app?.openDaemon?.(d.id))}>
                Open
              </button>
            )}
            {d.update ? (
              <button type="button" className="al-small" aria-label={`Update ${d.name}`} onClick={() => run(app?.updateDaemon?.(d.id))}>
                Update…
              </button>
            ) : null}
            {d.id === 'here' ? null : (
              <button type="button" className="al-small al-danger" aria-label={`Remove ${d.name}`} onClick={() => run(app?.forgetDaemon?.(d.id))}>
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="daemons-foot">
        <button type="button" onClick={() => run(app?.appPage?.('connect'))}>
          Connect to another daemon…
        </button>
      </div>
    </>
  )
}
