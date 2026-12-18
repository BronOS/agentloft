// The settings screens' `PluginApi` over the session: one daemon call each, in the protocol's own shapes.

import type { ChoiceOption, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../../session/session.ts'
import type { PluginApi, SettingField } from './shapes.ts'

/** A setting as the screens read it: the manifest's own names. A daemon that still answers `help` and plain `choices`
 * is read the same way (each choice its own label). */
export function settingField(f: Record<string, unknown>): SettingField {
  const { help, choices, ...rest } = f
  const out = { ...rest } as SettingField
  if (out.description === undefined && typeof help === 'string') out.description = help
  if (out.options === undefined && Array.isArray(choices)) out.options = choices.map((c): ChoiceOption => ({ id: String(c), label: String(c) }))
  return out
}

const inProject = (project: ProjectId | undefined) => (project === undefined ? {} : { project })

export function sessionApi(session: Pick<Session, 'call'>): PluginApi {
  const c = session.call.bind(session)
  return {
    list: () => c('plugin.list', {}),
    link: (path) => c('plugin.link', { path }),
    stage: (source) => c('plugin.stage', { source }),
    approve: (p) => c('plugin.approve', p),
    discard: async (stage) => void (await c('plugin.discard', { stage })),
    enable: async (plugin, project, on) => void (await c('plugin.enable', { plugin, project, on })),
    uninstall: async (plugin, deleteData) => void (await c('plugin.uninstall', { plugin, deleteData })),
    restart: async (plugin, project) => void (await c('plugin.restart', { plugin, ...inProject(project) })),
    status: async (plugin) => (await c('plugin.status', { plugin })).hosts,
    log: async (plugin, lines) => (await c('plugin.log', { plugin, ...(lines === undefined ? {} : { lines }) })).lines,
    settingsGet: async (plugin, project) => ({
      fields: (await c('plugin.settings.get', { plugin, ...inProject(project) })).fields.map((f) => settingField(f as Record<string, unknown>)),
    }),
    settingsSet: async (plugin, key, value, project) => void (await c('plugin.settings.set', { plugin, key, value, ...inProject(project) })),
    grantPreview: async (plugin, key, value, project) =>
      (await c('plugin.settings.grant', { plugin, key, value, ...inProject(project), preview: true })).permission,
    grant: async (plugin, key, value, project, approval) =>
      void (await c('plugin.settings.grant', { plugin, key, value, ...inProject(project), ...(approval === undefined ? {} : { approval }) })),
    setup: async (plugin, step, project) => void (await c('plugin.setup', { plugin, step, ...inProject(project) })),
    check: (plugin, project) => c('plugin.check', { plugin, ...inProject(project) }),
    visibility: async (plugin, project, guests, approval) =>
      void (await c('plugin.visibility', { plugin, project, guests, ...(approval === undefined ? {} : { approval }) })),
    indexList: (refresh) => c('plugin.index.list', refresh === undefined ? {} : { refresh }),
    setIndex: async (url) => void (await c('settings.set', { key: 'pluginIndex', value: url })),
  }
}
