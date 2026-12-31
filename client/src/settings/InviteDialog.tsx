// Share a project with a guest: who it is for, which tabs ("All tabs, and new ones" or "Only these tabs"), and when
// the link expires. Guests only watch. The link is shown once, in this dialog: closing it forgets the link. In the
// desktop app the app first asks the person in a system dialog; without its approval nothing is made.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { AccessInviteResult, InviteExpiry, ProjectInfo, ScopeKind, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type FormEvent } from 'react'
import { useApp, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { copyText, KindMark, Notice } from '../ui/kit.tsx'
import { ownersAlone } from '../main/tabs.ts'
import { toast } from '../ui/toast.tsx'
import { LocalLinkNotice } from './AllowClient.tsx'
import { isLocalLink, useNetwork } from './network.ts'

const EXPIRES: [InviteExpiry, string][] = [
  ['hour', 'In 1 hour'],
  ['day', 'In 1 day'],
  ['week', 'In 7 days'],
]

/** In the app, the system's "Allow?" names each tab of an invite, at most this many (desktop/src/main/confirm.ts
 * MAX_LISTED): more gets no approval, so the form stops at it and offers all tabs instead. */
const NAMED_MAX = 8

function until(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const sameDay = d.toDateString() === new Date().toDateString()
  return d.toLocaleString(undefined, sameDay ? { hour: '2-digit', minute: '2-digit' } : { dateStyle: 'medium', timeStyle: 'short' })
}

export function InviteDialog({
  project,
  tabs: all,
  open,
  onClose,
}: {
  project: ProjectInfo
  tabs: readonly TabInfo[]
  open: boolean
  onClose: () => void
}) {
  // No guest sees a file opened in a terminal program, invited to that tab or not.
  const tabs = all.filter((t) => !ownersAlone(t))
  // Nor an agent whose run was not known to be signed in as it began. Such a tab looks like any other, so it is named here.
  const hidden = all.filter((t) => t.signIn).map((t) => `“${t.title}”`)
  const { session } = useApp()
  const [network] = useNetwork()
  const id = useId()
  const [name, setName] = useState('Guest')
  const [scope, setScope] = useState<ScopeKind>('all')
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set())
  const [expires, setExpires] = useState<InviteExpiry>('hour')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The link made, with the name and tabs it was made for: closing the dialog while it is being made resets the
   * form, and the link that arrives later still says whose it is. */
  const [made, setMade] = useState<(AccessInviteResult & { name: string; what: string }) | null>(null)
  const [copied, setCopied] = useState(false)

  const close = () => {
    // The link lives only here: closing forgets it.
    setMade(null)
    setCopied(false)
    setError(null)
    setName('Guest')
    setScope('all')
    setChecked(new Set())
    setExpires('hour')
    onClose()
  }
  const chosen = tabs.filter((t) => checked.has(t.terminal))
  const what = scope === 'all' ? 'all tabs, and new ones' : chosen.map((t) => t.title).join(', ')
  const full = bridge != null && chosen.length >= NAMED_MAX
  const canCreate = name.trim() !== '' && (scope === 'all' || (chosen.length > 0 && (!bridge || chosen.length <= NAMED_MAX))) && !busy

  const create = async (e: FormEvent) => {
    e.preventDefault()
    if (!canCreate) return
    setBusy(true)
    setError(null)
    const forName = name.trim()
    const forWhat = what
    try {
      // In the app: the system's own "Allow?" first. No (or Esc, or a closed dialog) makes nothing; a confirmation
      // main could not word makes nothing either, and says why.
      const tabIds = scope === 'only' ? chosen.map((t) => t.terminal) : []
      // The app asks about exactly this invite: the project, the tabs and the expiry are what the approval allows.
      const asked = { kind: 'invite', project: project.id, scope, tabs: tabIds, expires } as const
      const approval = bridge ? await bridge.confirmWiden(asked) : undefined
      if (approval === null) return
      const result = await session.call('access.invite', {
        project: project.id,
        name: forName,
        scope,
        tabs: tabIds,
        expires,
        ...(approval ? { approval } : {}),
      })
      setMade({ ...result, name: forName, what: forWhat })
    } catch (err) {
      setError(why(err))
    } finally {
      setBusy(false)
    }
  }

  const revoke = () => {
    if (!made) return
    session
      .call('access.revokeInvite', { invite: made.invite })
      .then(() => {
        toast('Link revoked: it no longer works')
        close()
      })
      .catch((err: unknown) => setError(why(err)))
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Share ${project.name}`}
      width={520}
      foot={
        made ? (
          <>
            <button type="button" className="al-ghost al-start" onClick={revoke}>
              Revoke
            </button>
            <button type="button" onClick={close}>
              Done
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button type="submit" form={`${id}-f`} className="al-primary" disabled={!canCreate}>
              Create link
            </button>
          </>
        )
      }
    >
      {made ? (
        <>
          <Notice tone="ok" title={`Link for ${made.name}`}>
            Works once, until {until(made.expiresAt)}. Watch only: {made.what}. It is shown only now: copy it before you close
            this.
          </Notice>
          <div className="link">
            <input readOnly value={made.link} aria-label="Invite link" onFocus={(e) => e.target.select()} />
            <button type="button" className="al-primary" onClick={() => void copyText(made.link).then(setCopied)}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          {isLocalLink(made.link) ? <LocalLinkNotice info={network} onGo={close} /> : null}
          {error ? <p className="al-help">{error}</p> : null}
        </>
      ) : (
        <form id={`${id}-f`} className="invite" onSubmit={(e) => void create(e)}>
          <p className="al-muted">A guest sees this project’s shared tabs and nothing else. The link works for one person, once.</p>
          <div className="al-field">
            <label htmlFor={`${id}-for`}>For</label>
            <input id={`${id}-for`} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
            <span className="al-help">Shown in your guest list, and to you when they watch.</span>
          </div>
          <div className="al-field">
            <span className="al-label">They can</span>
            <span>Watch: they see the terminals, and cannot type in them.</span>
          </div>
          <div className="al-field">
            <span className="al-label" id={`${id}-tl`}>
              Tabs
            </span>
            <fieldset className="al-seg" aria-labelledby={`${id}-tl`}>
              <label>
                <input type="radio" name={`${id}-scope`} checked={scope === 'all'} onChange={() => setScope('all')} />
                All tabs, and new ones
              </label>
              <label>
                <input type="radio" name={`${id}-scope`} checked={scope === 'only'} onChange={() => setScope('only')} />
                Only these tabs
              </label>
            </fieldset>
            {scope === 'only' ? (
              <div className="checks">
                {tabs.length === 0 ? <span className="al-subtle">This project has no tabs to share yet.</span> : null}
                {tabs.map((t) => (
                  <label key={t.terminal}>
                    <input
                      type="checkbox"
                      checked={checked.has(t.terminal)}
                      disabled={full && !checked.has(t.terminal)}
                      aria-describedby={full && !checked.has(t.terminal) ? `${id}-max` : undefined}
                      onChange={(e) => {
                        const next = new Set(checked)
                        if (e.target.checked) next.add(t.terminal)
                        else next.delete(t.terminal)
                        setChecked(next)
                      }}
                    />
                    <KindMark kind={t.kind} />
                    {t.title}
                  </label>
                ))}
                {full ? (
                  <span className="al-help" id={`${id}-max`}>
                    The app names at most {NAMED_MAX} tabs by name when it asks you to allow the link.{' '}
                    <button type="button" className="al-ghost" onClick={() => setScope('all')}>
                      Share all tabs instead
                    </button>
                  </span>
                ) : null}
              </div>
            ) : null}
            <span className="al-help">
              A guest sees what the shared tabs show, their scrollback included. Terminals in a panel or an overlay, and files
              opened in a terminal program, are never shared.
            </span>
            {hidden.length === 1 ? (
              <span className="al-help">{hidden[0]} is not shown to guests: its screen may hold a sign-in. Run it again to share it.</span>
            ) : hidden.length ? (
              <span className="al-help">
                {hidden.slice(0, -1).join(', ')} and {hidden.at(-1)} are not shown to guests: their screens may hold a sign-in. Run them again to
                share them.
              </span>
            ) : null}
          </div>
          <div className="al-field">
            <label htmlFor={`${id}-exp`}>Link expires</label>
            <select id={`${id}-exp`} value={expires} onChange={(e) => setExpires(e.target.value as InviteExpiry)}>
              {EXPIRES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          {error ? <p className="al-help">{error}</p> : null}
        </form>
      )}
    </Dialog>
  )
}
