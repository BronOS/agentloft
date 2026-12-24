// Settings › Access: who may connect to this daemon. The clients are the owner's own apps and browsers; the guests are
// other people, who watch. Removing is always here. A client that removes itself is signed out: its connection ends,
// which is the success.

import { appWindow, bridge } from '@agentloft/sdk/bridge.ts'
import type { DeviceInfo, GuestInfo, InviteInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState } from 'react'
import { useApp, why } from '../context.ts'
import { Icon, Status } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { AllowClient } from './AllowClient.tsx'
import { InviteDialog } from './InviteDialog.tsx'
import { atStart, computerName, useNetwork } from './network.ts'
import { Group, Head } from './parts.tsx'

/** The id of the daemon's own computer, the holder of the local token file. */
export const LOCAL_DEVICE = 'local'

export function when(iso: string | null): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The day a client was allowed, as this browser counts days (its own time zone), year first. */
export function pairedDay(iso: string | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-CA')
}

function tabsText(m: { scope: 'all' | 'only'; tabs: readonly number[] }, titles: Map<number, string>): string {
  if (m.scope === 'all') return 'all tabs'
  return m.tabs.map((t) => titles.get(t) ?? `tab ${t}`).join(', ') || 'no tabs'
}

function ClientRow({ d, me, computer }: { d: DeviceInfo; me: string | null; computer: string }) {
  const { session } = useApp()
  const self = d.id === me
  const local = d.id === LOCAL_DEVICE
  const day = pairedDay(d.pairedAt)
  // The daemon's own computer holds its key as a file: its app and its terminal are always let in, and not removed.
  const name = local ? (self && bridge ? `Desktop app on ${computer}` : `${atStart(computer)} itself`) : d.name
  const remove = () =>
    session
      .call('access.removeDevice', { device: d.id })
      .then(() => toast(`${d.name} may no longer connect`))
      .catch((e: unknown) => {
        // Removing this browser ends its own connection before the answer arrives: that is the sign-out.
        if (!self) toast(why(e), { error: true })
      })
  const seen = self ? (appWindow ? 'this app' : 'this browser') : local ? 'its desktop app and its terminal' : d.online ? 'connected now' : `last seen ${when(d.lastSeen)}`
  return (
    <div className="dev-row">
      <span className="picon sm">
        <Icon name={/iPhone|iPad|Android/.test(d.name) ? 'phone' : 'window'} />
      </span>
      <div className="t">
        <b className="dev-name">
          <span className="nm">{name}</span>
        </b>
        <small>
          {seen}
          {!local && day ? ` · allowed ${day}` : null}
        </small>
      </div>
      {local ? (
        <small className="hint">Always allowed</small>
      ) : (
        // Each row's button says whose it is to a screen reader, starting with the word it shows.
        <button type="button" className="al-small al-danger" aria-label={`Remove ${d.name}${self ? ', this browser' : ''}`} onClick={() => void remove()}>
          Remove
        </button>
      )}
    </div>
  )
}

function GuestRow({ g, titles }: { g: GuestInfo; titles: Map<number, string> }) {
  const { session } = useApp()
  return (
    <div className="dev-row">
      <Status st={g.online ? 'waiting' : 'unknown'} label={g.online ? 'online' : 'offline'} />
      <div className="t">
        <b>{g.name}</b>
        <small>
          {g.online ? 'watching now' : 'offline'} · watch only · {tabsText(g, titles)} · since {when(g.since)}
        </small>
      </div>
      <button
        aria-label={`Remove ${g.name}`}
        type="button"
        className="al-small al-danger"
        onClick={() =>
          void session
            .call('access.removeGuest', { guest: g.id })
            .then(() => toast(`${g.name} removed: disconnected now`))
            .catch((e: unknown) => toast(why(e), { error: true }))
        }
      >
        Remove
      </button>
    </div>
  )
}

function InviteRow({ i }: { i: InviteInfo }) {
  const { session } = useApp()
  return (
    <div className="dev-row">
      <span className="picon sm">
        <Icon name="link" />
      </span>
      <div className="t">
        <b>Link for {i.name}</b>
        <small>not used yet · expires {when(i.expiresAt)}</small>
      </div>
      <button
        aria-label={`Revoke the link for ${i.name}`}
        type="button"
        className="al-small"
        onClick={() =>
          void session
            .call('access.revokeInvite', { invite: i.id })
            .then(() => toast('Link revoked'))
            .catch((e: unknown) => toast(why(e), { error: true }))
        }
      >
        Revoke
      </button>
    </div>
  )
}

export function Access({ from }: { from: ProjectInfo | null }) {
  const { model } = useApp()
  const [network] = useNetwork()
  const [inviting, setInviting] = useState<ProjectInfo | null>(null)
  const access = model.access
  const me = model.me.kind === 'owner' ? model.me.device : null
  if (!access) return null
  const titles = new Map(Object.values(model.tabs).flat().map((t) => [t.terminal, t.title]))
  const has = (p: ProjectInfo) => access.guests.some((g) => g.project === p.id) || access.invites.some((i) => i.project === p.id)
  // This window's project; and any other, closed ones too, while it has guests or links, so they can always be removed.
  const projects = [...model.projects.filter((p) => p.id === from?.id), ...model.projects.filter((p) => p.id !== from?.id && has(p))]
  return (
    <>
      <Head title="Access" sub="Who may connect to this daemon." />
      <Group title="Clients" desc="Your own apps and browsers. Each can do everything you can on this daemon." action={<AllowClient info={network} />}>
        {access.devices.map((d) => (
          <ClientRow key={d.id} d={d} me={me} computer={computerName(network)} />
        ))}
      </Group>
      {projects.map((p) => (
        <Group
          key={p.id}
          title={`Guests of ${p.name}`}
          desc="Other people. They watch the tabs you share, and nothing else."
          action={
            <button type="button" className="al-small" onClick={() => setInviting(p)}>
              Invite a guest…
            </button>
          }
        >
          {access.guests
            .filter((g) => g.project === p.id)
            .map((g) => (
              <GuestRow key={g.id} g={g} titles={titles} />
            ))}
          {access.invites
            .filter((i) => i.project === p.id)
            .map((i) => (
              <InviteRow key={i.id} i={i} />
            ))}
          {has(p) ? null : (
            <div className="dev-row">
              <small>No guests.</small>
            </div>
          )}
        </Group>
      ))}
      {inviting ? (
        <InviteDialog project={inviting} tabs={model.tabs[inviting.id] ?? []} open onClose={() => setInviting(null)} />
      ) : null}
    </>
  )
}
