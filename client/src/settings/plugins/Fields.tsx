// A plugin's settings, drawn from the fields it declares (the manifest's closed list of types). A per-project field
// says whether this project has its own value. A folder, a program or a server widens what the plugin may do: such a
// row does not save as one types; its Save asks first (the grant dialog). A list (`argv`, `list`) is one item a line.

import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Notice } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { Group, Row, Switch } from '../parts.tsx'
import { GrantDialog } from './Grant.tsx'
import { GRANT_TYPES, type Field, type PluginApi } from './shapes.ts'

type Values = Record<string, unknown>
type Loaded = { fields: Field[]; all: Values; here: Values | null; secretsSet: string[] }

const LISTS: ReadonlySet<Field['type']> = new Set(['argv', 'list'])
const text = (v: unknown) => (v === undefined || v === null ? '' : Array.isArray(v) ? v.join('\n') : String(v))

/** The saved values: on each field when the daemon puts them there, else in the values map. */
function valuesOf(r: { fields: Field[]; values?: Values }): Values {
  const out: Values = { ...r.values }
  for (const f of r.fields) if (f.value !== undefined) out[f.key] = f.value
  return out
}

/** A typed draft as the field's value: a number, or a list of its non-empty lines. */
function parsed(f: Field, draft: string): unknown {
  if (f.type === 'integer' || f.type === 'number') return Number(draft)
  if (LISTS.has(f.type)) return draft.split('\n').map((x) => x.trim()).filter(Boolean)
  return draft
}

export function Fields({ plugin, pluginName, project, api }: { plugin: string; pluginName: string; project: { id: ProjectId; name: string } | null; api: PluginApi }): ReactNode {
  const [s, setS] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [grant, setGrant] = useState<{ key: string; value: string; project?: ProjectId } | null>(null)
  const load = useCallback(
    () =>
      Promise.all([api.settingsGet(plugin), project ? api.settingsGet(plugin, project.id) : null]).then(
        ([all, here]) =>
          setS({
            fields: all.fields,
            all: valuesOf(all),
            here: here ? valuesOf(here) : null,
            secretsSet: [...all.secretsSet, ...all.fields.filter((f) => f.type === 'secret' && f.set).map((f) => f.key)],
          }),
        (e: unknown) => setError(why(e)),
      ),
    [api, plugin, project],
  )
  useEffect(() => {
    void load()
  }, [load])
  if (error)
    return (
      <Notice tone="error" title="Can’t read its settings">
        {error}
      </Notice>
    )
  if (!s || s.fields.length === 0) return null

  const save = (key: string, value: unknown, where?: ProjectId) =>
    api.settingsSet(plugin, key, value, where).then(load, (e: unknown) => toast(`Not saved: ${why(e)}`, { error: true }))

  return (
    <Group title="Settings">
      {s.fields.map((f) => {
        // A per-project field: this project's own value, when it differs from the all-projects one.
        const own = project !== null && f.perProject && s.here !== null && s.here[f.key] !== undefined && s.here[f.key] !== s.all[f.key]
        const value = own ? s.here![f.key] : s.all[f.key]
        const where = own ? project.id : undefined
        const scope =
          project && f.perProject ? (
            <span className="scope">
              {own ? (
                <>
                  <span className="al-chip" data-tone="accent">{`${project.name} only`}</span>
                  <button type="button" className="al-ghost" onClick={() => void save(f.key, null, project.id)}>
                    {`Use the all-projects value (${text(s.all[f.key])})`}
                  </button>
                </>
              ) : (
                <>
                  <span>All projects</span>
                  <button
                    type="button"
                    className="al-ghost"
                    onClick={() => void save(f.key, f.type === 'choice' ? (f.choices?.find((c) => c !== s.all[f.key]) ?? s.all[f.key]) : s.all[f.key], project.id)}
                  >
                    {`Set for ${project.name} only`}
                  </button>
                </>
              )}
            </span>
          ) : null
        const id = `pf-${plugin}-${f.key}`
        return (
          <Row key={f.key} id={id} label={f.label} help={<>{f.help}{scope}</>}>
            <Control
              id={id}
              field={f}
              value={value}
              secretSet={s.secretsSet.includes(f.key)}
              onSave={(v) => {
                if (GRANT_TYPES.has(f.type)) setGrant({ key: f.key, value: text(v), ...(where ? { project: where } : {}) })
                else void save(f.key, v, where)
              }}
            />
          </Row>
        )
      })}
      {grant ? (
        <GrantDialog
          plugin={plugin}
          pluginName={pluginName}
          field={grant.key}
          value={grant.value}
          {...(grant.project ? { project: grant.project } : {})}
          api={api}
          onClose={() => setGrant(null)}
          onDone={() => {
            setGrant(null)
            toast(`Saved. ${pluginName} may use ${grant.value}`)
            void load()
          }}
        />
      ) : null}
    </Group>
  )
}

/** One field's control. A switch and a choice save at once; typed values wait for Enter, leaving the field, or Save. */
function Control({ id, field: f, value, secretSet, onSave }: { id: string; field: Field; value: unknown; secretSet: boolean; onSave: (v: unknown) => void }): ReactNode {
  const [draft, setDraft] = useState<string | null>(null)
  if (f.type === 'boolean') return <Switch id={id} checked={value === true} onChange={(e) => onSave(e.target.checked)} />
  if (f.type === 'choice')
    return (
      <select id={id} value={text(value)} onChange={(e) => onSave(e.target.value)}>
        {(f.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    )
  const grant = GRANT_TYPES.has(f.type)
  const secret = f.type === 'secret'
  const saved = secret ? '' : text(value)
  const shown = draft ?? saved
  const changed = draft !== null && draft !== saved
  const commit = () => {
    if (!changed) return
    onSave(parsed(f, draft))
    setDraft(null)
  }
  // A grant and a secret save only by their button; anything else when the field is left (a list: one item a line).
  const button = grant || secret
  const common = {
    id,
    value: shown,
    autoComplete: 'off',
    className: grant || LISTS.has(f.type) ? 'mono' : undefined,
    onBlur: button ? undefined : commit,
  }
  return (
    <span className="pending">
      {LISTS.has(f.type) ? (
        <textarea {...common} rows={Math.min(6, Math.max(2, shown.split('\n').length))} onChange={(e) => setDraft(e.target.value)} />
      ) : (
        <input
          {...common}
          type={secret ? 'password' : f.type === 'integer' || f.type === 'number' ? 'number' : 'text'}
          step={f.type === 'integer' ? 1 : undefined}
          placeholder={secret && secretSet ? 'Saved' : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      )}
      {button && changed ? (
        <button type="button" className="al-small" onClick={commit}>
          {grant ? 'Save…' : 'Save'}
        </button>
      ) : null}
    </span>
  )
}
