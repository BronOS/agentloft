// The plugin shapes the settings screens draw (the protocol's), and the calls they make. The screens take a
// `PluginApi` rather than the session, so they are drawn and tested against plain data; `sessionApi` is the real one.

import type {
  BundledPlugin,
  Field,
  HostStatus,
  JsonValue,
  Permission,
  PictureKind,
  PlacementId,
  PluginIndexListResult,
  PluginInfo,
  PluginListResult,
  ProjectId,
  SettingField,
  Staged,
  StageSource,
} from '@agentloft/sdk/protocol.gen.ts'

export type { Field, HostStatus, IndexEntry, Permission, PluginInfo, PluginSource, SettingField, Staged } from '@agentloft/sdk/protocol.gen.ts'

export type PluginId = string


/** The field types that widen what a plugin may do: saving one is a grant. */
export const GRANT_TYPES: ReadonlySet<Field['type']> = new Set(['folder', 'program', 'host', 'server', 'argv'])

/** What the screens ask the daemon. `approval`: the system dialog's answer in the desktop app. */
export interface PluginApi {
  list(): Promise<PluginListResult>
  /** The plugins that come with agentloft and are not approved yet. */
  bundled(): Promise<BundledPlugin[]>
  /** The address of one of a plugin's pictures, good for one request within a minute. */
  picture(plugin: PluginId, kind: PictureKind): Promise<string>
  link(path: string): Promise<Staged>
  stage(source: StageSource): Promise<Staged>
  approve(p: { stage: string; enableIn?: ProjectId; downgrade?: true; oldData?: 'keep' | 'delete'; approval?: string }): Promise<{ plugin: PluginInfo }>
  discard(stage: string): Promise<void>
  /** `project` null: an app-wide plugin, on or off everywhere. */
  enable(plugin: PluginId, project: ProjectId | null, on: boolean): Promise<void>
  /** Puts one of its panels back in a project it is on in, or finds it there. */
  openPanel(plugin: PluginId, project: ProjectId, view: string): Promise<PlacementId>
  uninstall(plugin: PluginId, deleteData: boolean): Promise<void>
  restart(plugin: PluginId, project?: ProjectId): Promise<void>
  status(plugin: PluginId): Promise<HostStatus[]>
  log(plugin: PluginId, lines?: number): Promise<string[]>
  settingsGet(plugin: PluginId, project?: ProjectId): Promise<{ fields: SettingField[] }>
  /** `value` null clears a project's own value. */
  settingsSet(plugin: PluginId, key: string, value: JsonValue, project?: ProjectId): Promise<void>
  grantPreview(plugin: PluginId, key: string, value: JsonValue, project?: ProjectId): Promise<Permission>
  grant(plugin: PluginId, key: string, value: JsonValue, project: ProjectId | undefined, approval?: string): Promise<void>
  setup(plugin: PluginId, step: string, project?: ProjectId): Promise<void>
  check(plugin: PluginId, project?: ProjectId): Promise<{ ok: boolean; message: string }>
  /** Whether guests see an aware plugin's views in a project; turning it on widens what guests see. */
  visibility(plugin: PluginId, project: ProjectId, guests: boolean, approval?: string): Promise<void>
  indexList(refresh?: boolean): Promise<PluginIndexListResult>
  /** The index's address (a setting of the app's). */
  setIndex(url: string): Promise<void>
}
