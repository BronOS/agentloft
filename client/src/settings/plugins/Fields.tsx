// A plugin's settings, drawn from the fields it declares (a closed list of kinds). A per-project field says whether
// this project has its own value. A folder, a program or a server widens what the plugin may do: such a row does not
// save as one types; its Save asks first (the grant dialog).

import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Notice } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { Group, Row, Switch } from '../parts.tsx'
import { GrantDialog } from './Grant.tsx'
import { GRANT_KINDS, type Field, type PluginApi } from './shapes.ts'

type Loaded = { fields: Field[]; all: Record<string, unknown>; here: Record<string, unknown> | null; secretsSet: string[] }

const text = (v: unknown) => (v === undefined || v === null ? '' : String(v))

export function Fields({ plugin, pluginName, project, api }: { plugin: string; pluginName: string; project: { id: ProjectId; name: string } | null; api: PluginApi }): ReactNode {
  const [s, setS] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [grant, setGrant] = useState<{ key: string; value: string; project?: ProjectId } | null>(null)
  const load = useCallback(
    () =>
      Promise.all([api.settingsGet(plugin), project ? api.settingsGet(plugin, project.id) : null]).then(
        ([all, here]) => setS({ fields: all.fields, all: all.values, here: here?.values ?? null, secretsSet: all.secretsSet }),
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
                    onClick={() => void save(f.key, f.kind === 'choice' ? (f.choices?.find((c) => c !== s.all[f.key]) ?? s.all[f.key]) : s.all[f.key], project.id)}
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
                if (GRANT_KINDS.has(f.kind)) setGrant({ key: f.key, value: text(v), ...(where ? { project: where } : {}) })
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
  if (f.kind === 'bool') return <Switch id={id} checked={value === true} onChange={(e) => onSave(e.target.checked)} />
  if (f.kind === 'choice')
    return (
      <select id={id} value={text(value)} onChange={(e) => onSave(e.target.value)}>
        {(f.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    )
  const grant = GRANT_KINDS.has(f.kind)
  const shown = draft ?? (f.kind === 'secret' ? '' : text(value))
  const changed = draft !== null && draft !== (f.kind === 'secret' ? '' : text(value))
  const commit = () => {
    if (!changed) return
    onSave(f.kind === 'number' ? Number(draft) : draft)
    setDraft(null)
  }
  return (
    <span className="pending">
      <input
        id={id}
        type={f.kind === 'secret' ? 'password' : f.kind === 'number' ? 'number' : 'text'}
        className={grant ? 'mono' : undefined}
        placeholder={f.kind === 'secret' && secretSet ? 'Saved' : undefined}
        autoComplete="off"
        value={shown}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
        onBlur={grant || f.kind === 'secret' ? undefined : commit}
      />
      {(grant || f.kind === 'secret') && changed ? (
        <button type="button" className="al-small" onClick={commit}>
          {grant ? 'Save…' : 'Save'}
        </button>
      ) : null}
    </span>
  )
}
