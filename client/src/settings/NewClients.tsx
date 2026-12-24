// A client that signed in from a link is announced in every window of the owner but its own, until the person says they
// have seen it: whoever holds that link can do everything the owner can.

import type { DeviceInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useApp, why } from '../context.ts'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import './network.css'

function cameAt(iso: string | undefined): string {
  const d = iso ? new Date(iso) : null
  if (!d || Number.isNaN(d.getTime())) return ''
  const today = d.toDateString() === new Date().toDateString()
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return today ? ` at ${time}` : ` on ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} at ${time}`
}

export function NewClients() {
  const { model, session } = useApp()
  const me = model.me.kind === 'owner' ? model.me.device : null
  const fresh = (model.access?.devices ?? []).filter((d) => d.announced && d.id !== me)
  if (!me || !fresh.length) return null
  const call = (method: 'access.deviceSeen' | 'access.removeDevice', d: DeviceInfo, done?: string) =>
    void session.call(method, { device: d.id }).then(
      () => done && toast(done),
      (e: unknown) => toast(why(e), { error: true }),
    )
  return (
    <section className="new-clients" aria-label="New clients">
      {fresh.map((d) => (
        <Notice
          key={d.id}
          title={`New client: ${d.name}`}
          actions={[
            { label: 'It’s me', primary: true, onClick: () => call('access.deviceSeen', d) },
            { label: 'Remove', onClick: () => call('access.removeDevice', d, `${d.name} may no longer connect`) },
          ]}
        >
          It signed in{cameAt(d.pairedAt)} with a link, and can do everything you can.
        </Notice>
      ))}
    </section>
  )
}
