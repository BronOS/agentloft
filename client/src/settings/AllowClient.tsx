// Allow a client: a one-time link for another browser or app, with its QR code. The app on the daemon's own computer
// asks with the system's dialog first; anywhere else the link is made in a terminal there (`aloft link`).

import { bridge as appBridge, type Bridge } from '@agentloft/sdk/bridge.ts'
import type { AccessPairLinkResult, NetworkInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState } from 'react'
import { useApp, why } from '../context.ts'
import { navigate } from '../router.ts'
import { Dialog } from '../ui/dialog.tsx'
import { copyText, Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { CommandDialog } from './Command.tsx'
import { computerName, isLocalLink } from './network.ts'
import './network.css'

/** A QR code from its rows (`1` a dark square), with the light edge a camera needs around it. */
export function QrCode({ rows, label }: { rows: readonly string[]; label: string }) {
  const n = rows.length + 8
  const d = rows.flatMap((r, y) => [...r].flatMap((c, x) => (c === '1' ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join('')
  return (
    <svg className="qr" viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <path d={d} />
    </svg>
  )
}

/** Said beside a link that opens only on the daemon's own computer. */
export function LocalLinkNotice({ info, onGo, app = appBridge }: { info: NetworkInfo | null; onGo: () => void; app?: Bridge | null }) {
  return (
    <Notice
      title={`This link works on ${computerName(info, app)} only`}
      actions={[
        {
          label: 'Settings › Network',
          onClick: () => {
            onGo()
            navigate({ page: 'settings', section: 'network' })
          },
        },
      ]}
    >
      The daemon listens on localhost, and has no public URL.
    </Notice>
  )
}

export function AllowClient({ info, app = appBridge }: { info: NetworkInfo | null; app?: Bridge | null }) {
  const { session, model } = useApp()
  const [made, setMade] = useState<AccessPairLinkResult | null>(null)
  const [command, setCommand] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const mayAllow = model.me.kind === 'owner' && model.me.trusted
  const computer = computerName(info, app)
  const allow = async () => {
    if (!mayAllow) return setCommand(true)
    setBusy(true)
    try {
      const approval = app ? await app.confirmWiden({ kind: 'pair' }) : undefined
      if (approval === null) return
      setMade(await session.call('access.pairLink', { client: true, ...(approval ? { approval } : {}) }))
    } catch (e) {
      toast(`No link was made: ${why(e)}`, { error: true })
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    // The link lives only here: closing forgets it.
    setMade(null)
    setCopied(false)
  }
  return (
    <>
      <button type="button" className="al-small" disabled={busy} onClick={() => void allow()}>
        Allow a client…
      </button>
      {command ? (
        <CommandDialog title="Allow a client" command="aloft link" onClose={() => setCommand(false)}>
          Run this in a terminal on {computer}. It prints the link and its QR code.
        </CommandDialog>
      ) : null}
      <Dialog
        open={made !== null}
        onClose={close}
        title="Allow a client"
        width={560}
        foot={
          <button type="button" onClick={close}>
            Done
          </button>
        }
      >
        {made ? (
          <div className="allow">
            <p>Open this link in a browser, or paste it into the app on another computer. That client may then connect, as you.</p>
            <div className="pairing">
              {made.qr ? <QrCode rows={made.qr} label="QR code of the link" /> : null}
              <div>
                <div className="link">
                  <input readOnly className="mono" value={made.link} aria-label="Link" onFocus={(e) => e.target.select()} />
                  <button type="button" className="al-primary" data-autofocus onClick={() => void copyText(made.link).then(setCopied)}>
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <p>
                  Works once, until {new Date(made.expiresAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}. On a phone, scan
                  the code.
                </p>
                <p>Keep it to yourself. For another person, invite a guest.</p>
              </div>
            </div>
            {isLocalLink(made.link) ? <LocalLinkNotice info={info} app={app} onGo={close} /> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  )
}
