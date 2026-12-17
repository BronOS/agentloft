// Settings › Devices and guests: who can reach this agentloft. Removing is always here; adding a guest is the invite
// dialog. A device that removes itself is signed out: its connection ends, which is the success.

import type { DeviceInfo, GuestInfo, InviteInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState } from 'react'
import { useApp, why } from '../context.ts'
import { copyText, Icon, Status } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { InviteDialog } from './InviteDialog.tsx'
import { Group, Head, Row } from './parts.tsx'

/** The device id of this Mac, the holder of the local token file. */
export const LOCAL_DEVICE = 'local'

export function when(iso: string | null): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The day a device was paired, as this browser counts days (its own time zone), year first. */
export function pairedDay(iso: string | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-CA')
}

function tabsText(m: { scope: 'all' | 'only'; tabs: readonly number[] }, titles: Map<number, string>): string {
  if (m.scope === 'all') return 'all tabs'
  return m.tabs.map((t) => titles.get(t) ?? `tab ${t}`).join(', ') || 'no tabs'
}

function DeviceRow({ d, me }: { d: DeviceInfo; me: string | null }) {
  const { session } = useApp()
  const self = d.id === me
  const day = pairedDay(d.pairedAt)
  const remove = () =>
    session
      .call('access.removeDevice', { device: d.id })
      .then(() => toast(`${d.name} removed: it is signed out`))
      .catch((e: unknown) => {
        // Removing this browser ends its own connection before the answer arrives: that is the sign-out.
        if (!self) toast(why(e), { error: true })
      })
  return (
    <div className="dev-row">
      <span className="picon sm">
        <Icon name="window" />
      </span>
      <div className="t">
        <b className="dev-name">
          <span className="nm">{d.name}</span>
          {d.trusted ? (
            <span className="al-chip">
              <Icon name="shield" />
              Trusted
            </span>
          ) : null}
        </b>
        <small>
          {d.id === LOCAL_DEVICE ? 'where agentloft runs' : self ? 'this browser' : d.online ? 'connected now' : `seen ${when(d.lastSeen)}`}
          {d.id !== LOCAL_DEVICE && day ? ` · paired ${day}` : null}
        </small>
      </div>
      {d.id === LOCAL_DEVICE ? (
        // This computer holds the local token file: the daemon refuses to remove it, so nothing offers to. Another
        // trusted device can still be removed.
        <small className="hint">Always has access</small>
      ) : (
        <button
          type="button"
          className="al-small al-danger"
          // Each row's button says whose it is to a screen reader, starting with the words it shows.
          aria-label={self ? 'Sign out of this browser' : `Remove ${d.name}`}
          onClick={() => void remove()}
        >
          {self ? 'Sign out' : 'Remove'}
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

export function Access() {
  const { model } = useApp()
  const [inviting, setInviting] = useState<ProjectInfo | null>(null)
  const [copied, setCopied] = useState(false)
  const access = model.access
  const me = model.me.kind === 'owner' ? model.me.device : null
  if (!access) return null
  const titles = new Map(Object.values(model.tabs).flat().map((t) => [t.terminal, t.title]))
  return (
    <>
      <Head title="Devices and guests" sub="Who can reach this agentloft. Any of your devices can remove access." />
      <Group title="Your devices">
        {access.devices.map((d) => (
          <DeviceRow key={d.id} d={d} me={me} />
        ))}
      </Group>
      {model.projects
        // A closed project is listed while it has guests or pending invites, so they can always be removed here.
        .filter((p) => p.open || access.guests.some((g) => g.project === p.id) || access.invites.some((i) => i.project === p.id))
        .map((p) => {
          const guests = access.guests.filter((g) => g.project === p.id)
          const invites = access.invites.filter((i) => i.project === p.id)
          return (
            <Group key={p.id} title={`Guests in ${p.name}`} desc="A guest sees one project’s shared tabs, and watches only.">
              {guests.map((g) => (
                <GuestRow key={g.id} g={g} titles={titles} />
              ))}
              {invites.map((i) => (
                <InviteRow key={i.id} i={i} />
              ))}
              <div className="dev-row">
                <div className="t">
                  <b>Invite a guest</b>
                  <small>A link for one person, once, that expires.</small>
                </div>
                <button type="button" className="al-primary al-small" onClick={() => setInviting(p)}>
                  Invite…
                </button>
              </div>
            </Group>
          )
        })}
      <Group title="This computer">
        <Row label="Open agentloft in a browser on this computer" help="Prints a one-time sign-in link in the terminal: aloft open">
          <button type="button" onClick={() => void copyText('aloft open').then(setCopied)}>
            {copied ? 'Copied' : 'Copy command'}
          </button>
        </Row>
      </Group>
      {inviting ? (
        <InviteDialog project={inviting} tabs={model.tabs[inviting.id] ?? []} open onClose={() => setInviting(null)} />
      ) : null}
    </>
  )
}
