// A setting that widens what a plugin may do (a folder, a program, a server) is a grant: the owner approves the value
// when saving it, in the daemon's words (asked before anything is saved), and again on every change.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Notice } from '../../ui/kit.tsx'
import { ArmedButton, PermList } from './Permissions.tsx'
import type { Permission, PluginApi } from './shapes.ts'

export type GrantConfirm = ((what: { kind: 'settingsGrant'; plugin: string; project?: ProjectId; key: string; value: string }) => Promise<string | null>) | null

const systemConfirm: GrantConfirm = bridge ? (what) => bridge!.confirmWiden(what as never).catch(() => null) : null

export function GrantDialog({
  plugin,
  pluginName,
  field,
  value,
  project,
  api,
  onDone,
  onClose,
  confirm = systemConfirm,
}: {
  plugin: string
  pluginName: string
  field: string
  value: string
  project?: ProjectId
  api: PluginApi
  onDone: () => void
  onClose: () => void
  confirm?: GrantConfirm
}): ReactNode {
  const [perm, setPerm] = useState<Permission | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let gone = false
    api.grantPreview(plugin, field, value, project).then(
      (p) => !gone && setPerm(p),
      (e: unknown) => !gone && setError(why(e)),
    )
    return () => {
      gone = true
    }
  }, [api, plugin, field, value, project])
  const allow = async () => {
    setBusy(true)
    setError(null)
    try {
      const what = { kind: 'settingsGrant' as const, plugin, ...(project ? { project } : {}), key: field, value }
      const approval = confirm ? await confirm(what) : undefined
      if (approval === null) return
      await api.grant(plugin, field, value, project, approval)
      onDone()
    } catch (e) {
      setError(why(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Let ${pluginName} use ${value}?`}
      width={480}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          {perm ? (
            <ArmedButton disabled={busy} onClick={() => void allow()}>
              Allow and save
            </ArmedButton>
          ) : null}
        </>
      }
    >
      {perm ? <PermList perms={[perm]} /> : null}
      <p className="al-help">Asked again whenever this setting changes. An agent or a guest changing it allows nothing.</p>
      {error ? (
        <Notice tone="error" title="Not saved">
          {error}
        </Notice>
      ) : null}
    </Dialog>
  )
}
