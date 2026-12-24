// Settings › New tab menu: the entries the + menu offers, in order, where each opens, and its own key in this device's
// keys, flagged when it is lost here or takes a key programs use. Each is for all projects or one ("In"). The whole
// list is sent on every change; a new entry gets a fresh id.

import type { MenuEntry } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState } from 'react'
import { useApp } from '../context.ts'
import { where as current } from '../keys.ts'
import { useOwn } from '../own.ts'
import { dismissedAfter } from '../agents/menuAgents.ts'
import { agentGlyph, useAgents } from '../main/agents.ts'
import { launchHint } from '../main/entries.ts'
import { AgentMark, Icon, KindMark } from '../ui/kit.tsx'
import { EntryDialog, PLACES } from './EntryDialog.tsx'
import { entryKey, whereFrom } from './Keyboard.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item!)
  return next
}

export function NewTabMenu() {
  const { model } = useApp()
  const set = useSet()
  const id = useId()
  const s = model.settings
  const [editing, setEditing] = useState<MenuEntry | 'new' | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  const agents = useAgents()
  const own = useOwn()
  if (!s) return null
  const menu = s.newTabMenu
  const save = (next: MenuEntry[]) => {
    // An agent whose last entry goes stays out of the + menu until an entry for it comes back.
    const dismissed = dismissedAfter(menu, next, s.newTabDismissed)
    set({ key: 'newTabMenu', value: next })
    if (dismissed) set({ key: 'newTabDismissed', value: dismissed })
  }
  const scopeName = (e: MenuEntry) =>
    e.scope === 'all' ? 'All projects' : `${model.projects.find((p) => p.id === (e.scope as { project: string }).project)?.name ?? 'A removed project'} only`
  const editingEntry = editing === 'new' ? null : editing
  const w = whereFrom(s, own, current())
  const labelOf = (x: string) => menu.find((e) => e.id === x)?.label ?? x
  return (
    <>
      <Head
        title="New tab menu"
        sub="What the + button offers, in this order, and where each one opens."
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
            {e.launch.kind === 'agent' ? <AgentMark glyph={agentGlyph(e.launch, agents)} /> : <KindMark kind={e.launch.kind} />}
            <EntryCells entry={e} scope={scopeName(e)} k={entryKey(e, w, labelOf)} hint={launchHint(e.launch, agents, e.label)} />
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
          key={editingEntry?.id ?? 'new'}
          entry={editingEntry}
          onClose={() => setEditing(null)}
          onSave={(entry) => save(editingEntry ? menu.map((x) => (x.id === entry.id ? entry : x)) : [...menu, entry])}
          {...(editingEntry
            ? {
                onRemove: () => {
                  save(menu.filter((x) => x.id !== editingEntry.id))
                  setEditing(null)
                },
              }
            : {})}
        />
      ) : null}
    </>
  )
}

/** An entry's name and how it starts, where it opens, and its key as this device types it (struck through when it has
 * none here), else the projects it is offered in. Why a key is lost, or that it takes a key programs use, is a line
 * under the name, so every row keeps the same columns. */
function EntryCells({ entry, scope, k, hint }: { entry: MenuEntry; scope: string; k: ReturnType<typeof entryKey>; hint: string }) {
  const flag = entry.shortcut && k.keys ? (k.lost ?? k.takes) : null
  return (
    <>
      <span className="lbl">
        {entry.label}
        {hint ? <small className="m">{hint}</small> : null}
        {flag ? (
          <small className="why">
            <Icon name="warn" />
            {flag}
          </small>
        ) : null}
      </span>
      <span className="pl">{PLACES[entry.place]}</span>
      {entry.shortcut && k.keys ? (
        <span className="keyish">
          <span className={k.lost ? 'keys lost' : 'keys'} title={scope}>
            <kbd>{k.keys}</kbd>
          </span>
        </span>
      ) : (
        <span className="m keyish">{scope}</span>
      )}
    </>
  )
}
