// The plugin shapes the settings screens draw, as the protocol defines them, and the calls they make. The screens take
// a `PluginApi` rather than the session, so they are drawn and tested against plain data; the session's adapter is one
// function per call.

import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'

export type PluginId = string

/** One line of what a plugin may do, in the daemon's words and order (`run` first, then write, net, the rest). */
export interface Permission {
  key: string
  tone: 'run' | 'write' | 'net' | 'page' | 'read' | 'other'
  icon?: string
  text: (string | { code: string })[]
  more?: string
  new?: boolean
}

export type PluginSource =
  | { kind: 'linked'; path: string }
  | { kind: 'git'; url: string; tag: string; commit: string }
  | { kind: 'index'; id: string; url: string; tag: string; commit: string }

export interface PluginHead {
  id: PluginId
  name: string
  version: string
  author?: string
  icon?: string
  description?: string
}

/** A plugin fetched and read, waiting for the owner's approval. Always approvable: what cannot be is refused at once. */
export interface Staged {
  stage: string
  plugin: PluginHead
  source: PluginSource
  manifestHash: string
  permissions: Permission[]
  /** An update: what was already allowed. */
  kept?: Permission[]
  installed?: { version: string; source: PluginSource }
  downgrade: boolean
  oldData?: { source: PluginSource }
}

export interface PluginInfo extends PluginHead {
  scope: 'app' | 'project'
  source: PluginSource
  approvedAt: string
  on: ProjectId[]
  guests: ProjectId[]
  state: 'ok' | 'needsApproval' | 'revoked'
  revokedReason?: string
  update?: { version: string; widens: boolean; stage?: string }
  tagMoved?: { commit: string }
  guestAware: boolean
  hosts: string[]
  permissions: Permission[]
  grants: { key: string; value: string }[]
  settingsView?: number
  setup?: { title: string; text: string; button: string }[]
  data?: { bytes: number; secrets: number }
}

export interface HostStatus {
  project?: ProjectId
  state: 'absent' | 'starting' | 'ready' | 'stopping' | 'failed'
  pid?: number
  since: string
  restarts: number
  holds: { kind: string; reason?: string }[]
  lastExit?: { code?: number; signal?: string; why: string }
}

export interface IndexEntry {
  id: PluginId
  name: string
  description: string
  repo: string
  tag: string
  version: string
  sdk: string
  author?: string
  icon?: string
}

/** One setting a plugin declares, from the manifest's closed list of types. `folder`, `program` and `host` widen what
 * it may do: saving one is a grant. `argv` and `list` are lists of strings. */
export interface Field {
  key: string
  label: string
  help?: string
  type: 'string' | 'integer' | 'number' | 'boolean' | 'choice' | 'secret' | 'folder' | 'program' | 'host' | 'argv' | 'list'
  /** `choice` only. */
  choices?: string[]
  /** `folder` only: what the plugin may do there. */
  access?: 'read' | 'write'
  perProject: boolean
  default?: unknown
  /** The saved value; a secret's is never sent, only whether one is `set`. */
  value?: unknown
  set?: boolean
}

export const GRANT_TYPES: ReadonlySet<Field['type']> = new Set(['folder', 'program', 'host'])

export type Approval = string | null

/** What the screens ask the daemon. `approval`: the system dialog's answer in the desktop app (null in a browser). */
export interface PluginApi {
  list(): Promise<{ plugins: PluginInfo[]; secrets: { backend: 'keyfile'; state: 'ready' | 'locked' } }>
  link(path: string): Promise<Staged>
  stage(source: { kind: 'git'; url: string; tag: string } | { kind: 'index'; id: string } | { kind: 'update'; plugin: PluginId }): Promise<Staged>
  approve(p: { stage: string; enableIn?: ProjectId; downgrade?: true; oldData?: 'keep' | 'delete'; approval?: string }): Promise<{ plugin: PluginInfo }>
  discard(stage: string): Promise<void>
  enable(plugin: PluginId, project: ProjectId, on: boolean): Promise<void>
  uninstall(plugin: PluginId, deleteData: boolean): Promise<void>
  restart(plugin: PluginId, project?: ProjectId): Promise<void>
  status(plugin: PluginId): Promise<HostStatus[]>
  log(plugin: PluginId, lines?: number): Promise<string[]>
  settingsGet(plugin: PluginId, project?: ProjectId): Promise<{ fields: Field[]; values: Record<string, unknown>; secretsSet: string[] }>
  settingsSet(plugin: PluginId, key: string, value: unknown, project?: ProjectId): Promise<void>
  grantPreview(plugin: PluginId, key: string, value: string, project?: ProjectId): Promise<Permission>
  grant(plugin: PluginId, key: string, value: string, project: ProjectId | undefined, approval?: string): Promise<void>
  setup(plugin: PluginId, step: number, project?: ProjectId): Promise<void>
  check(plugin: PluginId, project?: ProjectId): Promise<{ ok: boolean; message: string }>
  /** Whether guests see an aware plugin's views in a project; turning it on widens what guests see. */
  visibility(plugin: PluginId, project: ProjectId, guests: boolean, approval?: string): Promise<void>
  indexList(refresh?: boolean): Promise<{ entries: IndexEntry[]; hidden: { id: PluginId; name: string; needs: string }[]; fetched: string; source: string }>
}
