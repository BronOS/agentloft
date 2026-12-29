// The settings screens' `PluginApi` over the session: one daemon call each, in the protocol's own shapes.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { Methods, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../../session/session.ts'
import type { PluginApi } from './shapes.ts'

const inProject = (project: ProjectId | undefined) => (project === undefined ? {} : { project })

/** How long a call waits for the window's connection: a screen drawn on a fresh load asks before it is up. */
export const CONNECT_WAIT_MS = 10_000

type Connected = Pick<Session, 'call' | 'client' | 'onClient'>

/** Resolves once the session has a live client; refused as not connected when none comes in time. */
export function connected(session: Connected): Promise<void> {
  if (session.client !== null) return Promise.resolve()
  return new Promise((res, rej) => {
    const off = session.onClient((c) => {
      if (c === null) return
      off()
      clearTimeout(timer)
      res()
    })
    const timer = setTimeout(() => {
      off()
      rej(new ProtocolError('failed', 'not connected to agentloft'))
    }, CONNECT_WAIT_MS)
  })
}

export function sessionApi(session: Connected): PluginApi {
  const c = <M extends keyof Methods>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> =>
    connected(session).then(() => session.call(method, params))
  return {
    list: () => c('plugin.list', {}),
    bundled: async () => (await c('plugin.bundled', {})).plugins,
    picture: async (plugin, kind) => `/d/${(await c('plugin.picture', { plugin, kind })).token}`,
    link: (path) => c('plugin.link', { path }),
    stage: (source) => c('plugin.stage', { source }),
    approve: (p) => c('plugin.approve', p),
    discard: async (stage) => void (await c('plugin.discard', { stage })),
    enable: async (plugin, project, on) => void (await c('plugin.enable', { plugin, project, on })),
    openPanel: async (plugin, project, view) => (await c('plugin.panel.open', { plugin, project, view })).placement,
    uninstall: async (plugin, deleteData) => void (await c('plugin.uninstall', { plugin, deleteData })),
    restart: async (plugin, project) => void (await c('plugin.restart', { plugin, ...inProject(project) })),
    status: async (plugin) => (await c('plugin.status', { plugin })).hosts,
    log: async (plugin, lines) => (await c('plugin.log', { plugin, ...(lines === undefined ? {} : { lines }) })).lines,
    settingsGet: (plugin, project) => c('plugin.settings.get', { plugin, ...inProject(project) }),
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
