// A plugin's settings, drawn from the fields it declares (the manifest's closed list of types). A per-project field
// says whether this project has its own value. A folder, a program or a server widens what the plugin may do: such a
// row does not save as one types; its Save asks first (the grant dialog). An `argv` is one item a line; a `list` is
// rows of its own fields.

import type { JsonValue, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Icon, Notice } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { Group, Row, Switch } from '../parts.tsx'
import { GrantDialog } from './Grant.tsx'
import { GRANT_TYPES, type Field, type PluginApi, type SettingField } from './shapes.ts'

type Values = Record<string, JsonValue>
type Loaded = { fields: SettingField[]; all: Values; here: Values | null }

const text = (v: unknown) => (v === undefined || v === null ? '' : Array.isArray(v) ? v.join('\n') : typeof v === 'object' ? JSON.stringify(v) : String(v))
/** Each field's saved value, by key. */
const valuesOf = (fields: readonly SettingField[]): Values => Object.fromEntries(fields.flatMap((f) => (f.value === undefined ? [] : [[f.key, f.value]])))
const obj = (v: JsonValue): Values => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Values) : {})
const same = (a: JsonValue | undefined, b: JsonValue | undefined) => JSON.stringify(a) === JSON.stringify(b)

/** A choice's words for its value. */
const optionLabel = (f: Field, v: unknown) => f.options?.find((o) => o.id === v)?.label ?? text(v)

/** A typed draft as the field's value: a number, or the non-empty lines of an argv. */
function parsed(f: Field, draft: string): JsonValue {
  if (f.type === 'integer' || f.type === 'number') return Number(draft)
  if (f.type === 'argv') return draft.split('\n').map((x) => x.trim()).filter(Boolean)
  return draft
}

export function Fields({ plugin, pluginName, project, api }: { plugin: string; pluginName: string; project: { id: ProjectId; name: string } | null; api: PluginApi }): ReactNode {
  const [s, setS] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [grant, setGrant] = useState<{ key: string; value: JsonValue; shown: string; project?: ProjectId } | null>(null)
  // Fields set for this project only from this page: theirs at once, so what is typed next is saved there too, before
  // the reload says so (and still when the value is the all-projects one).
  const [mine, setMine] = useState<ReadonlySet<string>>(new Set())
  const ownNow = (key: string, on: boolean) =>
    setMine((m) => {
      const next = new Set(m)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  const load = useCallback(
    () =>
      Promise.all([api.settingsGet(plugin), project ? api.settingsGet(plugin, project.id) : null]).then(
        ([all, here]) => setS({ fields: all.fields, all: valuesOf(all.fields), here: here ? valuesOf(here.fields) : null }),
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

  const save = (key: string, value: JsonValue, where?: ProjectId) =>
    api.settingsSet(plugin, key, value, where).then(load, (e: unknown) => toast(`Not saved: ${why(e)}`, { error: true }))

  return (
    <Group title="Settings">
      {s.fields.map((f) => {
        // A per-project field: this project's own value, when it differs from the all-projects one.
        const own =
          project !== null &&
          f.perProject &&
          (mine.has(f.key) || (s.here !== null && s.here[f.key] !== undefined && !same(s.here[f.key], s.all[f.key])))
        const value = (own ? s.here![f.key] : s.all[f.key]) ?? f.default ?? null
        const where = own ? project.id : undefined
        const allValue = s.all[f.key] ?? f.default ?? null
        const scope =
          project && f.perProject ? (
            <span className="scope">
              {own ? (
                <>
                  <span className="al-chip" data-tone="accent">{`${project.name} only`}</span>
                  <button
                    type="button"
                    className="al-ghost"
                    onClick={() => {
                      ownNow(f.key, false)
                      void save(f.key, null, project.id)
                    }}
                  >
                    {`Use the all-projects value (${optionLabel(f, allValue)})`}
                  </button>
                </>
              ) : (
                <>
                  <span>All projects</span>
                  <button
                    type="button"
                    className="al-ghost"
                    onClick={() => {
                      ownNow(f.key, true)
                      void save(f.key, f.type === 'choice' ? (f.options?.find((o) => o.id !== allValue)?.id ?? allValue) : allValue, project.id)
                    }}
                  >
                    {`Set for ${project.name} only`}
                  </button>
                </>
              )}
            </span>
          ) : null
        const id = `pf-${plugin}-${f.key}`
        return (
          <Row
            key={f.key}
            {...(f.type === 'list' ? {} : { id })}
            label={f.label}
            help={
              f.description || scope ? (
                <>
                  {f.description}
                  {scope}
                </>
              ) : undefined
            }
          >
            <Control
              id={id}
              field={f}
              value={value}
              secretSet={f.set === true}
              onSave={(v) => {
                if (GRANT_TYPES.has(f.type)) setGrant({ key: f.key, value: v, shown: Array.isArray(v) ? v.join(' ') : text(v), ...(where ? { project: where } : {}) })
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
          shown={grant.shown}
          {...(grant.project ? { project: grant.project } : {})}
          api={api}
          onClose={() => setGrant(null)}
          onDone={() => {
            setGrant(null)
            toast(`Saved. ${pluginName} may use ${grant.shown}`)
            void load()
          }}
        />
      ) : null}
    </Group>
  )
}

/** One field's control. A switch and a choice save at once; typed values wait for Enter, leaving the field, or Save. */
function Control({ id, field: f, value, secretSet, onSave }: { id: string; field: Field; value: JsonValue; secretSet: boolean; onSave: (v: JsonValue) => void }): ReactNode {
  const [draft, setDraft] = useState<string | null>(null)
  if (f.type === 'boolean') return <Switch id={id} checked={value === true} onChange={(e) => onSave(e.target.checked)} />
  if (f.type === 'choice')
    return (
      <select id={id} value={text(value)} onChange={(e) => onSave(e.target.value)}>
        {(f.options ?? []).map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    )
  if (f.type === 'list') return <ListEditor field={f} value={Array.isArray(value) ? value : []} onSave={onSave} />
  const grant = GRANT_TYPES.has(f.type)
  const secret = f.type === 'secret'
  const lines = f.type === 'argv' || (f.type === 'string' && f.multiline === true)
  const saved = secret ? '' : text(value)
  const shown = draft ?? saved
  const changed = draft !== null && draft !== saved
  const commit = () => {
    if (!changed) return
    onSave(parsed(f, draft))
    setDraft(null)
  }
  // A grant and a secret save only by their button; anything else when the field is left.
  const button = grant || secret
  const common = {
    id,
    value: shown,
    autoComplete: 'off',
    className: grant || f.type === 'argv' ? 'mono' : undefined,
    onBlur: button ? undefined : commit,
  }
  return (
    <span className="pending">
      {lines ? (
        <textarea {...common} rows={Math.min(6, Math.max(2, shown.split('\n').length))} maxLength={f.maxLength} onChange={(e) => setDraft(e.target.value)} />
      ) : (
        <input
          {...common}
          type={secret ? 'password' : f.type === 'integer' || f.type === 'number' ? 'number' : 'text'}
          step={f.type === 'integer' ? 1 : undefined}
          min={f.min}
          max={f.max}
          maxLength={f.maxLength}
          // A folder may start at the home folder: the daemon expands ~/ before it checks the folder.
          placeholder={secret && secretSet ? 'Saved' : f.type === 'folder' ? 'a full path, or ~/…' : f.type === 'server' ? 'http://studio.local:8080' : undefined}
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

/** A `list`: rows of its own fields (never a secret or a list), saved whole when a row is added, removed or left. */
function ListEditor({ field: f, value, onSave }: { field: Field; value: JsonValue[]; onSave: (v: JsonValue) => void }): ReactNode {
  const cols = f.of ?? []
  const [rows, setRows] = useState<Values[]>(() => value.map(obj))
  const full = f.maxItems !== undefined && rows.length >= f.maxItems
  const put = (next: Values[], now: boolean) => {
    setRows(next)
    if (now) onSave(next)
  }
  const blank = (): Values => Object.fromEntries(cols.map((c) => [c.key, c.default ?? (c.type === 'boolean' ? false : c.type === 'choice' ? (c.options?.[0]?.id ?? '') : '')]))
  return (
    <div className="list-edit">
      {rows.length ? (
        <table>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.key} scope="col">
                  {c.label}
                </th>
              ))}
              <th>
                <span className="al-sr">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map((c) => {
                  const label = `${c.label}, row ${i + 1}`
                  const set = (v: JsonValue, now: boolean) => put(rows.map((x, j) => (j === i ? { ...x, [c.key]: v } : x)), now)
                  return (
                    <td key={c.key}>
                      {c.type === 'boolean' ? (
                        <Switch aria-label={label} checked={r[c.key] === true} onChange={(e) => set(e.target.checked, true)} />
                      ) : c.type === 'choice' ? (
                        <select aria-label={label} value={text(r[c.key])} onChange={(e) => set(e.target.value, true)}>
                          {(c.options ?? []).map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={label}
                          type={c.type === 'integer' || c.type === 'number' ? 'number' : 'text'}
                          value={text(r[c.key])}
                          onChange={(e) => set(parsed(c, e.target.value), false)}
                          onBlur={() => onSave(rows)}
                        />
                      )}
                    </td>
                  )
                })}
                <td>
                  <button type="button" className="al-ghost al-icon" aria-label={`Remove row ${i + 1}`} onClick={() => put(rows.filter((_, j) => j !== i), true)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <button type="button" className="al-small" disabled={full} onClick={() => put([...rows, blank()], true)}>
        <Icon name="plus" />
        Add
      </button>
    </div>
  )
}
