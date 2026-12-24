// A New tab menu entry: what it runs (an agent with its model and effort, the login shell, or a command), its name,
// where it opens (and an overlay's size), its own shortcut, and the projects it is offered in. Editing an entry never
// moves what already runs from it: the place is read when it opens next.

import type { AgentInfo, EntryPlace, Launch, MenuEntry, MenuScope, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { newId } from '../ui/id.ts'
import { useApp } from '../context.ts'
import { where as current } from '../keys.ts'
import { useOwn } from '../own.ts'
import { commandLine, splitArgv } from '../main/argv.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { navigate } from '../router.ts'
import { whereFrom } from './Keyboard.tsx'
import { OVERLAY_SIZES } from '@agentloft/sdk/client-settings.ts'
import { ShortcutField, verdict } from './ShortcutField.tsx'
import './entries.css'

type Kind = 'agent' | 'shell' | 'command'
const KINDS: readonly [Kind, string][] = [
  ['agent', 'Agent'],
  ['shell', 'Shell'],
  ['command', 'Command'],
]

export const PLACES: Record<EntryPlace, string> = {
  tab: 'Tab',
  split: 'Split beside',
  left: 'Left panel',
  bottom: 'Bottom panel',
  right: 'Right panel',
  overlay: 'Overlay',
}
const PLACE_HELP: Record<EntryPlace, string> = {
  tab: 'A tab of its own in the tab row.',
  split: 'Beside the focused pane, to its right.',
  left: 'A tab in the left panel.',
  bottom: 'A tab in the bottom panel, under the work area.',
  right: 'A tab in the right panel.',
  overlay: 'Over the window. Its shortcut hides it, ✕ ends it; Esc goes to the program.',
}
/** The quick terminal: always there, always a shell in an overlay; only its name, size and key change. */
export const QUICK = 'quick'
const DEFAULT = 'default'

/** A small picture of the window and the part each place takes (the mock-up's). */
function PlacePic({ place }: { place: EntryPlace }): ReactNode {
  const on: Record<EntryPlace, [number, number, number, number]> = {
    tab: [22, 4, 30, 22],
    split: [38, 4, 14, 22],
    left: [4, 4, 15, 22],
    bottom: [22, 19, 30, 7],
    right: [44, 4, 8, 15],
    overlay: [26, 7, 22, 14],
  }
  const area: [number, number, number, number] | null =
    place === 'split' ? [22, 4, 14, 22] : place === 'bottom' ? [22, 4, 30, 13] : place === 'right' ? [22, 4, 20, 22] : place === 'left' || place === 'overlay' ? [22, 4, 30, 22] : null
  const [x, y, w, h] = on[place]
  return (
    <svg className="ppic" viewBox="0 0 56 30" aria-hidden="true">
      <rect className="win" x={1} y={1} width={54} height={28} rx={1.5} />
      <rect className="col" x={4} y={4} width={15} height={22} rx={1.5} />
      {area ? <rect className="area" x={area[0]} y={area[1]} width={area[2]} height={area[3]} rx={1.5} /> : null}
      <rect className="on" x={x} y={y} width={w} height={h} rx={1.5} />
    </svg>
  )
}

/** The efforts a model offers; "Default" passes nothing. */
export function effortsOf(agent: AgentInfo | undefined, model: string) {
  if (!agent) return []
  return agent.models.find((m) => m.id === model)?.efforts ?? agent.efforts
}

/** Why an agent would not start as it is, beside its name; ready and checking say nothing. */
export const STATE_WORDS: Partial<Record<AgentInfo['state'], string>> = {
  notInstalled: 'not installed',
  notSignedIn: 'not signed in',
  notApproved: 'not approved yet',
  failed: 'its check failed',
}

export function EntryDialog({
  entry,
  onClose,
  onSave,
  onRemove,
}: {
  entry: MenuEntry | null
  onClose: () => void
  onSave: (e: MenuEntry) => void
  onRemove?: () => void
}) {
  const { model, session } = useApp()
  const id = useId()
  const settings = model.settings
  const quick = entry?.id === QUICK
  const launch = entry?.launch
  const [kind, setKind] = useState<Kind>(launch?.kind ?? 'command')
  const [label, setLabel] = useState(entry?.label ?? '')
  const [line, setLine] = useState(launch?.kind === 'command' ? commandLine(launch.argv) : '')
  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  const [agent, setAgent] = useState(launch?.kind === 'agent' ? launch.agent : 'claude')
  const [modelId, setModelId] = useState(launch?.kind === 'agent' ? (launch.model ?? DEFAULT) : DEFAULT)
  const [effort, setEffort] = useState(launch?.kind === 'agent' ? (launch.effort ?? DEFAULT) : DEFAULT)
  /** Said when a model change took the effort back to Default. */
  const [reset, setReset] = useState<string | null>(null)
  const [place, setPlace] = useState<EntryPlace>(entry?.place ?? 'tab')
  const [size, setSize] = useState<number | null>(entry?.size ?? null)
  const [shortcut, setShortcut] = useState<Shortcut | null>(entry?.shortcut ?? null)
  const [scope, setScope] = useState(entry === null || entry.scope === 'all' ? 'all' : entry.scope.project)

  useEffect(() => {
    let live = true
    session.call('agents.list', {}).then(
      (r) => live && setAgents(r.agents),
      () => live && setAgents([]),
    )
    return () => {
      live = false
    }
  }, [session])

  const mine = useOwn()
  if (!settings) return null
  const info = agents?.find((a) => a.id === agent)
  const efforts = effortsOf(info, modelId)
  const pickModel = (m: string) => {
    setModelId(m)
    const offered = effortsOf(info, m)
    if (effort !== DEFAULT && !offered.some((e) => e.id === effort)) {
      const was = effortsOf(info, modelId).find((e) => e.id === effort)?.label ?? effort
      const name = info?.models.find((x) => x.id === m)?.label ?? m
      setEffort(DEFAULT)
      setReset(`${name} has no ${was} effort, so it is back to Default.`)
    } else setReset(null)
  }
  const pickAgent = (a: string) => {
    setAgent(a)
    setModelId(DEFAULT)
    setEffort(DEFAULT)
    setReset(null)
  }

  const split = splitArgv(line)
  const s: MenuScope = scope === 'all' ? 'all' : { project: scope }
  const w = whereFrom(settings, mine, current())
  const labelOf = (x: string) => settings.newTabMenu.find((e) => e.id === x)?.label ?? x
  const kept = entry?.shortcut !== undefined && shortcut === entry.shortcut
  const v = verdict(shortcut, w, { self: entry?.id ?? 'new', scope: s, labelOf, kept })
  const ok = label.trim() !== '' && (kind !== 'command' || split.ok) && (kind !== 'agent' || agents !== null) && !v.block
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!ok) return
    const l: Launch =
      kind === 'shell'
        ? { kind: 'shell' }
        : kind === 'agent'
          ? { kind: 'agent', agent, ...(modelId === DEFAULT ? {} : { model: modelId }), ...(effort === DEFAULT ? {} : { effort }) }
          : { kind: 'command', argv: split.ok ? split.argv : [] }
    const { size: _size, shortcut: _shortcut, ...rest } = entry ?? ({} as Partial<MenuEntry>)
    void _size
    void _shortcut
    onSave({
      ...rest,
      id: entry?.id ?? newId(),
      label: label.trim(),
      launch: l,
      scope: s,
      place,
      ...(place === 'overlay' && size !== null ? { size } : {}),
      ...(shortcut ? { shortcut } : {}),
    })
    onClose()
  }

  const defaultSize = mine.overlaySize
  return (
    <Dialog
      open
      onClose={onClose}
      title={entry ? `Edit “${entry.label}”` : 'Add to the New tab menu'}
      width={560}
      foot={
        <>
          {onRemove && !quick && launch?.kind !== 'shell' ? (
            <button type="button" className="al-danger al-start" onClick={onRemove}>
              Remove
            </button>
          ) : null}
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={!ok}>
            {entry ? 'Save' : 'Add'}
          </button>
        </>
      }
    >
      <form id={`${id}-f`} onSubmit={submit} className="entry-form">
        <div className="al-field">
          <span className="al-label">Kind</span>
          <fieldset className="al-seg" style={{ justifySelf: 'start' }}>
            <legend className="al-sr">Kind</legend>
            {KINDS.map(([k, name]) => (
              <label key={k}>
                <input type="radio" name={`${id}-k`} value={k} checked={kind === k} disabled={quick && k !== 'shell'} onChange={() => setKind(k)} />
                {name}
              </label>
            ))}
          </fieldset>
        </div>
        {kind === 'agent' ? (
          <>
            <div className="mde">
              <div className="al-field">
                <label htmlFor={`${id}-a`}>Agent</label>
                <select id={`${id}-a`} value={agent} disabled={agents === null} onChange={(e) => pickAgent(e.target.value)}>
                  {(agents ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                      {STATE_WORDS[a.state] ? ` (${STATE_WORDS[a.state]})` : ''}
                    </option>
                  ))}
                  {/* An entry whose agent no plugin offers now keeps it, said so. */}
                  {agents && !info ? <option value={agent}>{`${agent} (no plugin)`}</option> : null}
                </select>
              </div>
              <div className="al-field">
                <label htmlFor={`${id}-m`}>Model</label>
                <select id={`${id}-m`} value={modelId} disabled={!info} onChange={(e) => pickModel(e.target.value)}>
                  {(info?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="al-field">
                <label htmlFor={`${id}-e`}>Effort</label>
                <select
                  id={`${id}-e`}
                  value={effort}
                  disabled={!info || efforts.length <= 1}
                  aria-describedby={`${id}-eh`}
                  onChange={(e) => {
                    setEffort(e.target.value)
                    setReset(null)
                  }}
                >
                  {efforts.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <span className={`al-help${reset ? ' reset' : ''}`} id={`${id}-eh`} role={reset ? 'status' : undefined}>
              {reset ?? (info ? `Default: ${info.label}’s own.` : agents === null ? 'Reading the agents…' : 'No agent is known.')}
            </span>
            {info?.state === 'notInstalled' ? (
              <Notice
                tone="warn"
                title={`${info.label} is not installed on this computer`}
                actions={[
                  {
                    label: 'Open Settings › Agents',
                    onClick: () => {
                      onClose()
                      navigate({ page: 'settings', section: 'agents', sub: info.id })
                    },
                  },
                ]}
              >
                You can save the entry: it says “not installed” in the + menu until you install it. Its models show once it is found.
              </Notice>
            ) : null}
          </>
        ) : null}
        <div className={kind === 'command' ? 'two' : undefined}>
          <div className="al-field">
            <label htmlFor={`${id}-l`}>Name in the menu</label>
            <input id={`${id}-l`} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
            {kind === 'shell' ? <span className="al-help">Runs your login shell in the project’s folder.</span> : null}
          </div>
          {kind === 'command' ? (
            <div className="al-field">
              <label htmlFor={`${id}-c`}>Command</label>
              <input
                id={`${id}-c`}
                value={line}
                spellCheck={false}
                autoComplete="off"
                style={{ fontFamily: 'var(--al-font-mono)' }}
                onChange={(e) => setLine(e.target.value)}
                aria-describedby={`${id}-ch`}
              />
            </div>
          ) : null}
        </div>
        {kind === 'command' ? (
          <div className="al-field">
            <span className="al-help" id={`${id}-ch`}>
              {line.trim() === '' ? 'Run directly, not through a shell.' : split.ok ? 'It starts as:' : split.error}
            </span>
            {split.ok ? (
              <div className="argv">
                {split.argv.map((x, i) => (
                  <code key={i}>{x === '' ? '""' : x}</code>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="al-field">
          <span className="al-label">Opens in</span>
          <fieldset className="places">
            <legend className="al-sr">Opens in</legend>
            {(Object.keys(PLACES) as EntryPlace[]).map((p) => (
              <label key={p}>
                <input
                  type="radio"
                  name={`${id}-p`}
                  value={p}
                  checked={place === p}
                  disabled={quick && p !== 'overlay'}
                  onChange={() => setPlace(p)}
                />
                <PlacePic place={p} />
                <span>{p === 'split' ? 'Split' : PLACES[p]}</span>
              </label>
            ))}
          </fieldset>
          <span className="al-help">{quick ? 'The quick terminal is always an overlay.' : PLACE_HELP[place]}</span>
        </div>
        {place === 'overlay' ? (
          <div className="al-field">
            <span className="al-label">Size</span>
            <fieldset className="al-seg" style={{ justifySelf: 'start' }}>
              <legend className="al-sr">Overlay size</legend>
              <label>
                <input type="radio" name={`${id}-z`} checked={size === null} onChange={() => setSize(null)} />
                Default ({defaultSize}%)
              </label>
              {OVERLAY_SIZES.map((n) => (
                <label key={n}>
                  <input type="radio" name={`${id}-z`} checked={size === n} onChange={() => setSize(n)} />
                  {n}
                </label>
              ))}
            </fieldset>
          </div>
        ) : null}
        <ShortcutField value={shortcut} onChange={setShortcut} where={w} verdict={v} />
        {quick ? null : (
          <div className="al-field" style={{ maxWidth: '50%' }}>
            <label htmlFor={`${id}-s`}>In</label>
            <select id={`${id}-s`} value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="all">All projects</option>
              {model.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} only
                </option>
              ))}
            </select>
          </div>
        )}
      </form>
    </Dialog>
  )
}
