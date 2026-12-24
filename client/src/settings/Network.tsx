// Settings › Network: where the daemon listens, who may call it, and the URL its links use. Four plain fields and one
// line saying what it listens on. How the daemon is reached, and how safe that is, is the owner's to decide: the page
// states facts and does not warn (docs/design/017-remote §1).
//
// Only the daemon's own computer changes them: the desktop app there asks with the system's dialog; anywhere else the
// same form is checked, and Save ends with the command to run there (§3).

import { appWindow, bridge as appBridge, type AppWindow, type Bridge } from '@agentloft/sdk/bridge.ts'
import type { NetworkField, NetworkInfo, NetworkSettings } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { toast } from '../ui/toast.tsx'
import { when } from './Access.tsx'
import { useDaemons } from './daemons.ts'
import { AddressField } from './AddressField.tsx'
import { CommandDialog } from './Command.tsx'
import { computerName, onThisComputer, useNetwork } from './network.ts'
import './network.css'
import { Head, Row } from './parts.tsx'

type Form = { listen: string; port: string; allow: string; publicUrl: string }
const FIELDS: readonly NetworkField[] = ['listen', 'port', 'allow', 'publicUrl']
const formOf = (s: NetworkSettings): Form => ({ ...s, port: String(s.port) })
const LOOPBACK = /^127\./

/** An address with a port, an IPv6 one in brackets. */
const at = (ip: string, port: number | string) => `${ip.includes(':') ? `[${ip}]` : ip}:${port}`

/** The one line that says what the daemon listens on now. */
export function stateLine(info: NetworkInfo): string {
  const { listen, port } = info.settings
  const last = info.lastElsewhere ? ` Last reached from elsewhere ${when(info.lastElsewhere)}.` : ''
  if (info.state.kind === 'waiting') return `Waiting for ${listen}. Listening on localhost:${port} meanwhile.${last}`
  if (info.state.kind === 'failed') return `${info.state.why} Listening on localhost:${port} meanwhile.`
  return `Listening on ${at(listen, port)}.${last}`
}

/** What links start with while no public URL is set, for the values in the form. */
function linksFor(f: Form, info: NetworkInfo): string {
  if (LOOPBACK.test(f.listen)) return `http://localhost:${f.port}`
  if (f.listen === info.settings.listen && f.port === String(info.settings.port) && !info.settings.publicUrl) return info.links
  return f.listen === '0.0.0.0' ? 'this computer’s address' : `http://${at(f.listen, f.port)}`
}

export function Network({ app = appBridge, win = appWindow }: { app?: Bridge | null; win?: AppWindow | null }) {
  // In the app, on another computer's daemon: whether this one has a daemon of its own.
  const none = useDaemons(win)?.some((d) => d.id === 'here' && d.state === 'none') ?? false
  const { session, model } = useApp()
  const [info, setInfo] = useNetwork()
  const id = useId()
  /** What was typed and not saved yet; null shows the daemon's own values. */
  const [draft, setDraft] = useState<Form | null>(null)
  const [errors, setErrors] = useState<Partial<Record<NetworkField, string | undefined>>>({})
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null)
  const [command, setCommand] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  if (!info) return <Head title="Network" sub="Where this daemon listens, and the URL its links use." />

  const f = draft ?? formOf(info.settings)
  const computer = computerName(info, app)
  // Only the daemon's own computer: the app there, or its own credential.
  const mayChange = model.me.kind === 'owner' && model.me.trusted
  const change = (field: NetworkField) => (v: string) => {
    setDraft({ ...f, [field]: v })
    setErrors((e) => ({ ...e, [field]: undefined }))
    setFailed(null)
    if (field === 'publicUrl') setTested(null)
  }

  const test = async () => {
    if (!f.publicUrl.trim()) return setTested({ ok: false, text: 'Enter a public URL first.' })
    if (f.publicUrl.trim() !== info.settings.publicUrl) return setTested({ ok: false, text: 'Save it first: the daemon tests the URL it has.' })
    await runTest()
  }
  const runTest = async () => {
    setTested({ ok: true, text: 'Testing…' })
    try {
      const r = await session.call('network.test', {})
      setTested({ ok: r.kind === 'works', text: r.message })
    } catch (e) {
      setTested({ ok: false, text: why(e) })
    }
  }

  const refuse = (found: Partial<Record<NetworkField, string>>) => {
    setErrors(found)
    // The first wrong field takes the focus, and a screen reader reads its error there.
    const first = FIELDS.find((x) => found[x])
    if (first) form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus()
  }

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const port = /^\d{1,5}$/.test(f.port.trim()) ? Number(f.port.trim()) : 0
    if (port < 1 || port > 65535) return refuse({ port: 'A port is a number from 1 to 65535.' })
    setBusy(true)
    setFailed(null)
    try {
      const checked = await session.call('network.check', { settings: { ...f, port } })
      if (checked.problems.length) return refuse(Object.fromEntries(checked.problems.map((p) => [p.field, p.message])))
      if (checked.command === null) {
        setDraft(null)
        toast('Nothing to change')
        return
      }
      if (!mayChange) return setCommand(checked.command)
      const approval = app ? await app.confirmWiden({ kind: 'network', was: info.settings, settings: checked.settings }) : undefined
      if (approval === null) return
      setInfo(await session.call('network.set', { settings: checked.settings, ...(approval ? { approval } : {}) }))
      setDraft(null)
      toast('Saved')
      if (checked.settings.publicUrl) await runTest()
    } catch (err) {
      setFailed(`Not saved: ${why(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const reset = async () => {
    setResetting(false)
    try {
      setInfo(await session.call('network.reset', {}))
      setDraft(null)
      setErrors({})
      setTested(null)
      toast('Listening on localhost only')
    } catch (e) {
      // From elsewhere this very connection ends: that is the reset.
      if (onThisComputer()) setFailed(`Not changed: ${why(e)}`)
    }
  }

  const props = (field: NetworkField) => ({
    id: `${id}-${field}`,
    name: field,
    className: 'mono',
    autoCapitalize: 'none',
    autoCorrect: 'off',
    autoComplete: 'off',
    spellCheck: false,
    'aria-invalid': errors[field] ? true : undefined,
    'aria-describedby': `${errors[field] ? `${id}-${field}-e ` : ''}${id}-${field}-h`,
  })
  const field = (name: NetworkField, label: string, control: ReactNode, help: ReactNode) => (
    <div className="al-field">
      <label htmlFor={`${id}-${name}`}>{label}</label>
      {control}
      {errors[name] ? (
        <span className="al-error" id={`${id}-${name}-e`}>
          {errors[name]}
        </span>
      ) : null}
      <span className="al-help" id={`${id}-${name}-h`}>
        {help}
      </span>
    </div>
  )
  const known = LOOPBACK.test(f.listen) || f.listen === '0.0.0.0' || f.listen === '::' || info.addresses.some((a) => a.ip === f.listen)

  return (
    <>
      <Head title="Network" sub="Where this daemon listens, and the URL its links use." />
      <form ref={form} className="al-set-card netform" aria-label="Network" noValidate onSubmit={(e) => void save(e)}>
        <div className="two">
          {field(
            'listen',
            'Listen address',
            <AddressField {...props('listen')} value={f.listen} onChange={change('listen')} addresses={info.addresses} />,
            f.listen.trim() && !known ? 'Not up on this computer now. The daemon starts listening on it when it appears.' : null,
          )}
          {field(
            'port',
            'Port',
            <input {...props('port')} type="text" inputMode="numeric" value={f.port} disabled={info.portFixed} onChange={(e) => change('port')(e.target.value)} />,
            info.portFixed
              ? 'Set on the daemon’s command line.'
              : f.port !== String(info.settings.port)
                ? 'Browsers that use localhost will have to sign in again.'
                : null,
          )}
        </div>
        {field(
          'allow',
          'Allowed IPs',
          <input {...props('allow')} type="text" placeholder="any" value={f.allow} onChange={(e) => change('allow')(e.target.value)} />,
          'Addresses or ranges, such as 10.0.0.0/8, separated by commas. Behind a proxy, filter there: agentloft sees only the proxy’s address.',
        )}
        {field(
          'publicUrl',
          'Public URL',
          <div className="link">
            <input {...props('publicUrl')} type="text" inputMode="url" placeholder="https://example.com" value={f.publicUrl} onChange={(e) => change('publicUrl')(e.target.value)} />
            <button type="button" onClick={() => void test()}>
              Test
            </button>
          </div>,
          f.publicUrl.trim() ? 'Links start with this, and its host name is accepted.' : `Empty: links start with ${linksFor(f, info)}`,
        )}
        <output className={tested && !tested.ok ? 'say al-error' : 'say'}>{tested?.text}</output>
        <div className="foot">
          <output className={failed || info.state.kind === 'failed' ? 'al-error' : undefined}>{failed ?? stateLine(info)}</output>
          {info.settings.listen !== '127.0.0.1' || info.settings.publicUrl ? (
            <button type="button" onClick={() => (onThisComputer() ? void reset() : setResetting(true))}>
              Reset to localhost only
            </button>
          ) : null}
          <button type="submit" className="al-primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
      {none ? (
        <div className="al-set-card none-here">
          <Row label="No daemon on this computer" help="Install it to run terminals and agents here too.">
            <button type="button" onClick={() => void win?.appPage?.('install').catch((e: unknown) => toast(why(e), { error: true }))}>
              Install…
            </button>
          </Row>
        </div>
      ) : null}
      {command !== null ? (
        <CommandDialog title={onThisComputer() ? 'Finish in a terminal' : `Finish on ${computer}`} command={command} onClose={() => setCommand(null)}>
          {onThisComputer()
            ? `A web page may not change these settings by itself. Run this in a terminal on ${computer}. It shows what changes and asks first.`
            : `The daemon’s settings are changed on ${computer} itself, so a wrong value cannot cut you off for good. Run this there. It shows what changes and asks first.`}
        </CommandDialog>
      ) : null}
      <Dialog
        open={resetting}
        onClose={() => setResetting(false)}
        title="Reset to localhost only?"
        width={460}
        foot={
          <>
            <button type="button" className="al-danger" onClick={() => void reset()}>
              Reset
            </button>
            <button type="button" data-autofocus onClick={() => setResetting(false)}>
              Cancel
            </button>
          </>
        }
      >
        <p>This window comes from elsewhere, so it loses its connection too. To open it again, change the settings on {computer}.</p>
      </Dialog>
    </>
  )
}
