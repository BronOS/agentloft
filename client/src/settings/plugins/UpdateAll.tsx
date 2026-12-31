// Update all: the plugins with an update in one dialog, each with its versions and what it newly asks for, then one button.
// What a plugin newly asks for is never folded; at the end the same list says which were updated, and why one was not.

import { bridge } from '@agentloft/sdk/bridge.ts'
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react'
import { ArmedButton } from '../../ui/armed.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { PluginIcon, systemConfirm, type Confirm } from './Approve.tsx'
import { PermList } from './Permissions.tsx'
import type { PluginApi, PluginInfo } from './shapes.ts'
import { asks, UpdateRound, type Step, type System, type UpdateRow } from './updateAll.ts'
import './plugins.css'

interface Props {
  plugins: readonly PluginInfo[]
  api: PluginApi
  onClose: () => void
  confirm?: Confirm
  system?: System | null
}

/** One system question for all; null in a browser, and in an app older than the page, which asks about each. */
const systemUpdates: System | null =
  bridge?.seeUpdate && bridge.confirmUpdates && bridge.approveUpdate ? { see: bridge.seeUpdate, ask: bridge.confirmUpdates, approve: bridge.approveUpdate } : null

const count = (n: number) => `${n} ${n === 1 ? 'plugin' : 'plugins'}`
/** Where one that was not updated is, by the daemon's last word. */
const place = (r: UpdateRow) => (r.now === undefined ? `Was at ${r.was}` : r.now === null ? 'Not installed any more' : r.now === r.was ? `Stays at ${r.was}` : `Now at ${r.now}`)
const names = (rows: readonly UpdateRow[]) => new Intl.ListFormat('en').format(rows.map((r) => r.name))

/** The line over the list: how far it is, and what to look at. */
export function summary(rows: readonly UpdateRow[], step: Step): string {
  const at = (...a: UpdateRow['at'][]) => rows.filter((r) => a.includes(r.at))
  const [updated, not] = [at('updated'), at('not', 'cannot')]
  if (step === 'reading') return 'Reading what is new in each…'
  if (step === 'asking') return 'Your computer asks you first…'
  if (step === 'updating') {
    const [now] = at('updating')
    return now ? `Updating ${now.name}…` : 'Updating…'
  }
  const [sure, unsure] = [not.filter((r) => r.now !== undefined), not.filter((r) => r.now === undefined)]
  if (step === 'done') return [updated.length ? `${count(updated.length)} updated.` : unsure.length ? '' : 'Nothing was updated.', ...(sure.length ? [`Not updated: ${names(sure)}.`] : []), ...(unsure.length ? [`Not confirmed: ${names(unsure)}.`] : [])].filter(Boolean).join(' ')
  const ready = at('ready')
  const more = ready.filter(asks)
  const rest = ready.length - more.length
  const [who, asking] = [more.length ? (rest === 1 ? 'The other' : 'The others') : rest === 1 ? 'It' : 'They', rest === 1 ? 'asks' : 'ask']
  return [
    more.length ? `${names(more)} ${more.length === 1 ? 'asks' : 'ask'} for more than you allowed before.` : '',
    rest ? `${who} ${asking} for nothing new.` : '',
    not.length ? `Can’t be updated now: ${names(not)}.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

export function UpdateAll({ plugins, api, onClose, confirm = systemConfirm, system = systemUpdates }: Props): ReactNode {
  const [round, setRound] = useState<UpdateRound | null>(null)
  // The plugins as they were when it was asked for: an update takes its plugin out of the page's list.
  const asked = useRef({ plugins, api, confirm, system })
  useEffect(() => {
    const r = new UpdateRound(asked.current.api, asked.current.plugins, asked.current.confirm, asked.current.system)
    setRound(r)
    void r.read()
    return () => r.leave()
  }, [])
  return round ? <Shown round={round} asksAgain={system ? 'once' : confirm ? 'each' : null} onClose={onClose} /> : null
}

/** Closed as Esc closes it, so the browser gives the focus back. */
const close = (e: MouseEvent<HTMLButtonElement>) => e.currentTarget.closest('dialog')?.close()

function Shown({ round, asksAgain, onClose }: { round: UpdateRound; asksAgain: 'once' | 'each' | null; onClose: () => void }): ReactNode {
  const rows = useSyncExternalStore(round.subscribe, round.shown)
  const { step } = round
  const busy = step === 'asking' || step === 'updating'
  const last = useRef<HTMLButtonElement>(null)
  // The pressed button is gone at the end: the keyboard goes on from the one in its place.
  useEffect(() => {
    if (step === 'done') last.current?.focus()
  }, [step])
  const n = rows.filter((r) => r.at !== 'cannot').length
  const closed = () => {
    // With the plugins updated, the button that opened it is not there any more: the focus is nowhere, or (Safari) still in here.
    const at = document.activeElement
    if (!at || at === document.body || at.closest('dialog')) document.querySelector<HTMLElement>('.plug-tabs [aria-current]')?.focus()
    onClose()
  }
  return (
    <Dialog
      open
      held={busy}
      onClose={closed}
      title={step === 'done' ? 'Plugin updates' : `Update ${count(n)}?`}
      width={560}
      foot={
        step === 'done' ? (
          <button ref={last} type="button" className="al-primary" onClick={close}>
            Close
          </button>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={close}>
              Not now
            </button>
            {/* A new button once everything is read, so its second starts when there is something to read. */}
            <ArmedButton key={step === 'reading' ? 'reading' : 'read'} disabled={step !== 'ready'} onClick={() => void round.run()}>
              {step === 'updating' ? 'Updating…' : `Update ${count(n)}`}
            </ArmedButton>
          </>
        )
      }
    >
      <output className="al-muted">{summary(rows, step)}</output>
      <ul className="up-list">
        {rows.map((r) => (
          <Row key={r.id} r={r} done={step === 'done'} />
        ))}
      </ul>
      {step === 'done' ? null : (
        <p className="al-help up-help">
          Until you update, each keeps running as it is, and its data stays.
          {asksAgain === 'once' ? ' Your computer asks once more before anything is updated.' : asksAgain ? ' Your computer asks once more about each of them.' : ''}
        </p>
      )}
    </Dialog>
  )
}

function Row({ r, done }: { r: UpdateRow; done: boolean }): ReactNode {
  const s = done ? undefined : r.staged
  const fresh = s?.permissions ?? []
  return (
    <li>
      <div className="up-row">
        <PluginIcon icon={r.icon} plugin={r.id} />
        <div className="t">
          <b>{r.name}</b>
          <small>{done && r.at !== 'updated' ? place(r) : `${r.was} to ${r.next}`}</small>
        </div>
        <State at={done && r.at === 'cannot' ? 'not' : r.at} unsure={r.unsure || done ? r.now === undefined : false} />
      </div>
      {r.why ? <p className="up-why">{r.why}</p> : null}
      {s ? (
        <div className="up-new">
          {fresh.length ? <PermList perms={fresh} /> : <p>{`Asks for nothing more than ${r.was}.`}</p>}
          {s.kept?.length ? (
            <details className="kept">
              <summary>{`Already allowed (${s.kept.length})`}</summary>
              <PermList perms={s.kept} compact />
            </details>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function State({ at, unsure }: { at: UpdateRow['at']; unsure: boolean }): ReactNode {
  if (at === 'updated')
    return (
      <span className="al-chip" data-tone="ok">
        Updated
      </span>
    )
  if (at === 'cannot' || at === 'not')
    return (
      <span className="al-chip" data-tone="error">
        {at === 'cannot' ? 'Can’t update' : unsure ? 'Not confirmed' : 'Not updated'}
      </span>
    )
  const words = { reading: 'Reading…', ready: '', waiting: 'Waiting', updating: 'Updating…' }[at]
  return words ? <span className="up-at">{words}</span> : null
}
