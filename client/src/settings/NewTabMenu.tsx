// Settings › New tab menu: the entries the + menu offers, in order, each for all projects or one ("In"). The whole
// list is sent on every change; a new entry gets a fresh id.

import type { Launch, MenuEntry, MenuScope } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type FormEvent } from 'react'
import { useApp } from '../context.ts'
import { splitArgv } from '../main/argv.ts'
import { launchHint } from '../main/Side.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { Icon, KindMark } from '../ui/kit.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'

/** Quotes a word back into the line it came from, so editing an entry shows what `splitArgv` reads. */
export function quoteWord(w: string): string {
  return w !== '' && /^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`
}

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item!)
  return next
}

function EntryDialog({
  entry,
  open,
  onClose,
  onSave,
  onRemove,
}: {
  entry: MenuEntry | null
  open: boolean
  onClose: () => void
  onSave: (e: MenuEntry) => void
  onRemove?: () => void
}) {
  const { model } = useApp()
  const id = useId()
  const [kind, setKind] = useState<Launch['kind']>(entry?.launch.kind ?? 'command')
  const [label, setLabel] = useState(entry?.label ?? '')
  const [line, setLine] = useState(entry?.launch.kind === 'command' ? entry.launch.argv.map(quoteWord).join(' ') : '')
  const [scope, setScope] = useState(entry === null || entry.scope === 'all' ? 'all' : entry.scope.project)
  const split = splitArgv(line)
  const ok = label.trim() !== '' && (kind === 'shell' || split.ok)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!ok) return
    const launch: Launch = kind === 'shell' || !split.ok ? { kind: 'shell' } : { kind: 'command', argv: split.argv }
    const s: MenuScope = scope === 'all' ? 'all' : { project: scope }
    onSave({ id: entry?.id ?? crypto.randomUUID(), label: label.trim(), launch, scope: s })
    onClose()
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={entry ? `Edit “${entry.label}”` : 'Add to the New tab menu'}
      width={500}
      foot={
        <>
          {onRemove ? (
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
          <span className="al-label" id={`${id}-kl`}>
            Kind
          </span>
          <fieldset className="al-seg" aria-labelledby={`${id}-kl`} style={{ justifySelf: 'start' }}>
            {(['shell', 'command'] as const).map((k) => (
              <label key={k}>
                <input type="radio" name={`${id}-k`} checked={kind === k} onChange={() => setKind(k)} />
                {k === 'shell' ? 'Shell' : 'Command'}
              </label>
            ))}
          </fieldset>
        </div>
        <div className="al-field">
          <label htmlFor={`${id}-l`}>Name in the menu</label>
          <input id={`${id}-l`} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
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
            <span className="al-help" id={`${id}-ch`}>
              {line.trim() === '' ? 'Run directly, not through a shell.' : split.ok ? 'It starts as:' : split.error}
            </span>
            {split.ok ? (
              <div className="argv">
                {split.argv.map((w, i) => (
                  <code key={i}>{w === '' ? '""' : w}</code>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="al-field">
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
      </form>
    </Dialog>
  )
}

export function NewTabMenu() {
  const { model } = useApp()
  const set = useSet()
  const id = useId()
  const s = model.settings
  const [editing, setEditing] = useState<MenuEntry | 'new' | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  if (!s) return null
  const menu = s.newTabMenu
  const save = (next: MenuEntry[]) => set({ key: 'newTabMenu', value: next })
  const scopeName = (e: MenuEntry) =>
    e.scope === 'all' ? 'All projects' : `${model.projects.find((p) => p.id === (e.scope as { project: string }).project)?.name ?? 'A removed project'} only`
  const current = editing === 'new' ? null : editing
  return (
    <>
      <Head
        title="New tab menu"
        sub="What the + button offers, in this order."
        right={
          <button type="button" className="al-primary" onClick={() => setEditing('new')}>
            <Icon name="plus" />
            Add entry
          </button>
        }
      />
      <ul className="al-set-card nt-list" aria-label="Entries">
        {menu.map((e, i) => (
          // Dragging is the pointer's way to reorder; the up and down buttons are the keyboard's.
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <li
            key={e.id}
            className={`nt-row${dragging === i ? ' dragging' : ''}`}
            draggable
            onDragStart={(ev) => {
              setDragging(i)
              ev.dataTransfer.effectAllowed = 'move'
            }}
            onDragEnd={() => setDragging(null)}
            onDragOver={(ev) => ev.preventDefault()}
            onDrop={(ev) => {
              ev.preventDefault()
              if (dragging !== null && dragging !== i) save(move(menu, dragging, i))
              setDragging(null)
            }}
          >
            <span className="grip" title="Drag to reorder" aria-hidden="true">
              <Icon name="grip" />
            </span>
            <KindMark kind={e.launch.kind} />
            <span className="lbl">{e.label}</span>
            <span className="m">{launchHint(e.launch)}</span>
            <span className="al-chip">{scopeName(e)}</span>
            <span className="acts">
              <button
                type="button"
                className="al-small al-ghost al-icon"
                aria-label={`Move ${e.label} up`}
                disabled={i === 0}
                onClick={() => save(move(menu, i, i - 1))}
              >
                <Icon name="chev" />
              </button>
              <button
                type="button"
                className="al-small al-ghost al-icon down"
                aria-label={`Move ${e.label} down`}
                disabled={i === menu.length - 1}
                onClick={() => save(move(menu, i, i + 1))}
              >
                <Icon name="chev" />
              </button>
              <button type="button" className="al-small al-ghost" onClick={() => setEditing(e)}>
                Edit
              </button>
            </span>
          </li>
        ))}
      </ul>
      <div style={{ height: 20 }} />
      <Group title="Default">
        <Row id={`${id}-d`} label="New tab starts" help="What New tab’s first entry and its key start.">
          <select id={`${id}-d`} value={s.newTabDefault} onChange={(e) => set({ key: 'newTabDefault', value: e.target.value })}>
            {menu.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}
              </option>
            ))}
          </select>
        </Row>
        <Row id={`${id}-sw`} label="Switch to a tab I open">
          <Switch id={`${id}-sw`} checked={s.switchToOpened} onChange={(e) => set({ key: 'switchToOpened', value: e.target.checked })} />
        </Row>
      </Group>
      {editing !== null ? (
        <EntryDialog
          key={current?.id ?? 'new'}
          entry={current}
          open
          onClose={() => setEditing(null)}
          onSave={(entry) => save(current ? menu.map((x) => (x.id === entry.id ? entry : x)) : [...menu, entry])}
          {...(current
            ? {
                onRemove: () => {
                  save(menu.filter((x) => x.id !== current.id))
                  setEditing(null)
                },
              }
            : {})}
        />
      ) : null}
    </>
  )
}
