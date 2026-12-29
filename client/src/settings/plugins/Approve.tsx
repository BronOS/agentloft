// Core's approval of a staged plugin: an install, an add from a folder, or an update that asks for more. The words are
// the daemon's (`Permission[]`, in its order); the approving button arms after about a second; in the desktop app the
// system's own dialog asks after this one, and nothing is approved without both.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { Approve, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import type { IconName } from '../../ui/icons.ts'
import { ICONS } from '../../ui/icons.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Icon, Notice } from '../../ui/kit.tsx'
import { useAgents } from '../../main/agents.ts'
import { ArmedButton, PermList } from './Permissions.tsx'
import type { PluginApi, PluginInfo, PluginSource, Staged } from './shapes.ts'
import './plugins.css'

/** A plugin's icon: the one it declares; without one, an adapter's (a plugin `plugin` whose agent the daemon lists) is
 * its agent's mark, as Settings › Agents draws it, and any other's the plugin icon. */
export function PluginIcon({ icon, plugin }: { icon?: string | undefined; plugin?: string | undefined }): ReactNode {
  const agents = useAgents()
  const declared = icon && icon in ICONS ? (icon as IconName) : null
  const agent = plugin && !declared ? agents?.find((a) => a.plugin === plugin) : undefined
  if (agent)
    return (
      <span className="al-am pl-am" aria-hidden="true">
        {agent.mark}
      </span>
    )
  return (
    <span className="picon">
      <Icon name={declared ?? 'puzzle'} />
    </span>
  )
}

/** Where a plugin came from, as its row and its page say it. */
export function SourceLine({ source }: { source: PluginSource }): ReactNode {
  if (source.kind === 'bundled')
    return (
      <span className="src">
        <Icon name="folder" />
        Bundled with agentloft
      </span>
    )
  if (source.kind === 'linked')
    return (
      <span className="src">
        <Icon name="folder" />
        Linked: <code>{source.path}</code>
        <span className="al-chip" title="Runs code from this folder as you; edits run at the next restart">
          linked
        </span>
      </span>
    )
  return (
    <span className="src">
      <Icon name="git" />
      <code>{source.url.replace(/^https:\/\//, '')}</code>
      <code>{source.tag}</code>
      <code>{source.commit}</code>
    </span>
  )
}

/** What the system's dialog is asked to allow, in the desktop app; null: no system dialog here. */
export type Confirm = ((what: Extract<Approve, { kind: 'install' }>) => Promise<string | null>) | null

const systemConfirm: Confirm = bridge ? (what) => bridge!.confirmWiden(what) : null

export function ApproveDialog({
  staged,
  project,
  projects,
  api,
  onDone,
  onClose,
  confirm = systemConfirm,
  firstStart,
  approveAgent,
}: {
  staged: Staged
  /** The project Settings was opened from: "Turn it on in" offers it. */
  project: { id: ProjectId; name: string } | null
  /** Every project there is now: "On in all current projects" turns it on in each (a new project starts with none). */
  projects: readonly { id: ProjectId }[]
  api: PluginApi
  onDone: (p: PluginInfo) => void
  onClose: () => void
  confirm?: Confirm
  /** A bundled agent started for the first time, by its name: approved once, then on in every project. */
  firstStart?: string
  /** A bundled agent approved from Settings › Agents, by its name: on in every project, nothing started. */
  approveAgent?: string
}): ReactNode {
  /** A bundled agent's approval, at its first start or from Settings › Agents: on in every project. */
  const agent = firstStart ?? approveAgent
  const { plugin: p, source } = staged
  const update = staged.installed !== undefined
  const linked = source.kind === 'linked'
  const [where, setWhere] = useState<'here' | 'all'>(agent ? 'all' : 'here')
  const [older, setOlder] = useState(false)
  const [oldData, setOldData] = useState<'keep' | 'delete' | null>(null)
  const [opens, setOpens] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Every question the stage raised needs its answer before the button does anything.
  const answered = (!staged.downgrade || older) && (!staged.oldData || oldData !== null)

  const cancel = () => {
    void api.discard(staged.stage).catch(() => {})
    onClose()
  }
  const approve = async () => {
    setBusy(true)
    setError(null)
    try {
      // What the person chose, once: the system's dialog words it and binds it, and the install sends the same.
      const chose = {
        ...(staged.oldData && oldData ? { oldData } : {}),
        ...(!update && project ? { enableIn: project.id } : {}),
        ...(staged.takes?.length && !opens ? { openTypes: false } : {}),
      }
      const approval = confirm ? await confirm({ kind: 'install', stage: staged.stage, manifestHash: staged.manifestHash, ...chose }) : undefined
      if (approval === null) return
      const r = await api.approve({
        stage: staged.stage,
        ...chose,
        ...(staged.downgrade ? { downgrade: true as const } : {}),
        ...(approval ? { approval } : {}),
      })
      let done = r.plugin
      // A first start turns it on everywhere, from a project or from Settings with none open.
      if (!update && (project || agent) && where === 'all') {
        const rest = projects.filter((x) => x.id !== project?.id)
        for (const x of rest) await api.enable(done.id, x.id, true)
        done = { ...done, on: [...new Set([...done.on, ...rest.map((x) => x.id)])] }
      }
      onDone(done)
    } catch (e) {
      setError(why(e))
    } finally {
      setBusy(false)
    }
  }

  const fresh = update ? staged.permissions.filter((x) => x.new) : staged.permissions
  const back = update && staged.downgrade
  const title = firstStart
    ? `Start ${firstStart} for the first time?`
    : approveAgent
      ? `Approve ${approveAgent}?`
      : back
        ? `Go back to ${p.name} ${p.version}?`
        : update
          ? `Update ${p.name} to ${p.version}?`
          : linked
            ? `Add ${p.name} from a folder?`
            : `Install ${p.name}?`
  const button = firstStart ? `Approve and start ${firstStart}` : approveAgent ? 'Approve' : back ? 'Go back' : update ? 'Update' : linked ? 'Add and turn on' : 'Install and turn on'
  const was = staged.installed?.version
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width={520}
      foot={
        <>
          <button type="button" onClick={cancel}>
            {update ? 'Not now' : 'Cancel'}
          </button>
          <ArmedButton disabled={!answered || busy} onClick={() => void approve()}>
            {button}
          </ArmedButton>
        </>
      }
    >
      <div className="detail-head">
        <PluginIcon icon={p.icon} plugin={p.id} />
        <div className="t">
          <b>
            {p.name} {p.version}
            {p.author ? <span className="al-subtle"> by {p.author}</span> : null}
          </b>
          <SourceLine source={source} />
        </div>
      </div>
      {update ? (
        <p className="al-muted">
          {fresh.length
            ? `${p.version} asks for more than ${was}. Until you ${back ? 'go back' : 'update'}, ${was} keeps running as it is.`
            : `${p.version} asks for nothing more than ${was}.`}
        </p>
      ) : null}
      {linked ? (
        <Notice tone="warn" title="It runs code from this folder as you">
          agentloft reads the folder in place. What you save there runs at the next restart; a change that asks for more asks you again first.
        </Notice>
      ) : null}
      {staged.downgrade ? (
        <Notice tone="warn" title={`${p.version} is older than the version installed${was ? ` (${was})` : ''}`}>
          <label className="check">
            <input type="checkbox" checked={older} onChange={(e) => setOlder(e.target.checked)} /> Install the older version anyway
          </label>
        </Notice>
      ) : null}
      {staged.oldData ? (
        <fieldset className="al-field">
          <legend className="al-label">{`${p.name} left data from an earlier install`}</legend>
          <label className="check">
            <input type="radio" name="olddata" checked={oldData === 'keep'} onChange={() => setOldData('keep')} /> Keep it and use it
          </label>
          <label className="check">
            <input type="radio" name="olddata" checked={oldData === 'delete'} onChange={() => setOldData('delete')} /> Delete it and start empty
          </label>
        </fieldset>
      ) : null}
      {fresh.length ? (
        <div className="al-field">
          <span className="al-label">{update ? 'New in this version' : 'It asks to'}</span>
          <PermList perms={fresh} />
        </div>
      ) : null}
      {/* The daemon's lines, one tick for them all: "Opens .sh files, instead of Shell". */}
      {staged.takes?.length ? (
        <div className="al-field takes">
          <label className="check">
            <input type="checkbox" checked={opens} onChange={(e) => setOpens(e.target.checked)} />
            <span>
              {staged.takes.map((line) => (
                <span key={line}>{line} </span>
              ))}
            </span>
          </label>
          <span className="al-help">Without the tick they open as before, and it is only offered under “Open with…”.</span>
        </div>
      ) : null}
      {/* Not something it asks for: a choice the owner makes per project, said apart. */}
      {staged.guestAware ? <p className="al-help">Its views can be shown to guests you invite, in a project where you turn that on.</p> : null}
      {update && staged.kept?.length ? (
        <details className="kept">
          <summary>{`Already allowed (${staged.kept.length})`}</summary>
          <PermList perms={staged.kept} compact />
        </details>
      ) : null}
      {firstStart ? (
        <p className="al-help">
          You approve it once; then {firstStart} is on in every project. It uses {firstStart}’s own settings and sign-in: agentloft keeps no key for it.
        </p>
      ) : approveAgent ? (
        <p className="al-help">Approved once, it is on in every project. It uses {approveAgent}’s own settings and sign-in.</p>
      ) : null}
      {!update && project && !agent ? (
        <div className="al-field">
          <fieldset className="al-seg">
            <legend className="al-sr">Turn it on in</legend>
            <label>
              <input type="radio" name="where" checked={where === 'here'} onChange={() => setWhere('here')} />
              {project.name}
            </label>
            <label>
              <input type="radio" name="where" checked={where === 'all'} onChange={() => setWhere('all')} />
              On in all current projects
            </label>
          </fieldset>
          <span className="al-help">You can change this on its page later. An update that asks for more asks you again.</span>
        </div>
      ) : null}
      {error ? (
        <Notice tone="error" title="Not approved">
          {error}
        </Notice>
      ) : null}
    </Dialog>
  )
}
