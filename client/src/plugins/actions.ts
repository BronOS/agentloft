// The plugins' actions where the client draws them: each place asks which actions show for its target, as the daemon
// last said (the snapshot, then `action.changed`). A press is sent only for one of those, never from a page message.

import type { ActionInfo, ActionPlace, ActionTarget, CoreIcon, PluginInfo, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { IconName } from '../ui/icons.ts'

/** One action as a place draws it: its state for this target applied. */
export interface Shown {
  plugin: string
  pluginName: string
  action: string
  label: string
  icon?: IconName
  disabled: boolean
  pressed?: boolean
  busy: boolean
  badge?: string
  target: ActionTarget
}

/** The daemon's core icons, as the client's icon set names them. */
export const CORE_ICON: Record<CoreIcon, IconName> = {
  check: 'check',
  play: 'play',
  refresh: 'refresh',
  external: 'external',
  pen: 'pen',
  search: 'search',
  trash: 'trash',
  info: 'info',
  bubble: 'bubble',
  files: 'files',
  filePlus: 'filePlus',
  folderPlus: 'folderPlus',
  eye: 'eye',
  list: 'list',
  gear: 'gear',
  spark: 'spark',
  term: 'term',
  mail: 'mail',
}

/** Two targets are one when they name the same thing (an overlay's data compared as JSON). */
export function sameTarget(a: ActionTarget, b: ActionTarget): boolean {
  if ('terminal' in a) return 'terminal' in b && a.terminal === b.terminal
  if ('view' in a) return 'view' in b && a.view === b.view
  if ('project' in a) return 'project' in b && a.project === b.project
  return 'overlay' in b && a.overlay.type === b.overlay.type && JSON.stringify(a.overlay.data) === JSON.stringify(b.overlay.data)
}

/** The actions a place shows for a target, in the daemon's order, grouped by nothing: `byPlugin` groups them. */
export function actionsAt(
  actions: readonly ActionInfo[],
  plugins: readonly PluginInfo[] | null,
  place: ActionPlace,
  target: ActionTarget,
  /** The window's project: a target state the daemon gave for another project is not this one (a typed overlay's data
   * can be the same in two projects, each with its own state). */
  project: ProjectId | null,
  /** Whether the agent in a terminal has replies: an action marked `agentReplies` shows only there. */
  replies: (terminal: number) => boolean = () => false,
): Shown[] {
  const names = new Map((plugins ?? []).map((p) => [p.id, p.name]))
  return actions.flatMap((a) => {
    if (a.place !== place) return []
    if (a.only === 'agentReplies' && !('terminal' in target && replies(target.terminal))) return []
    const t = a.targets.find((x) => (x.project === undefined || x.project === project) && sameTarget(x.target, target))
    if (!t || t.hidden) return []
    const icon = a.icon ? CORE_ICON[a.icon] : undefined
    return [
      {
        plugin: a.plugin,
        pluginName: names.get(a.plugin) ?? a.plugin,
        action: a.action,
        label: t.label ?? a.label,
        ...(icon ? { icon } : {}),
        disabled: t.disabled === true || t.busy === true,
        ...(t.pressed !== undefined ? { pressed: t.pressed } : {}),
        busy: t.busy === true,
        ...(t.badge !== undefined ? { badge: t.badge } : {}),
        target: t.target,
      },
    ]
  })
}

/** Shown actions by plugin, each plugin once, in the order its first action came. */
export function byPlugin(shown: readonly Shown[]): { plugin: string; pluginName: string; actions: Shown[] }[] {
  const out = new Map<string, { plugin: string; pluginName: string; actions: Shown[] }>()
  for (const s of shown) {
    const g = out.get(s.plugin) ?? { plugin: s.plugin, pluginName: s.pluginName, actions: [] }
    g.actions.push(s)
    out.set(s.plugin, g)
  }
  return [...out.values()]
}

/** A button's stable hook for tests: `<plugin>/<action>`. */
export const actionHook = (s: Pick<Shown, 'plugin' | 'action'>) => `${s.plugin}/${s.action}`

/** What a press sends: always from the person's click or key on core's own control, so it counts as a gesture. */
export function pressParams(project: ProjectId, s: Shown) {
  return { project, plugin: s.plugin, action: s.action, target: s.target }
}

/** The palette's plugin actions: each aimed at the selected tab when the action lists that tab, else at the project. */
export function paletteActions(
  actions: readonly ActionInfo[],
  plugins: readonly PluginInfo[] | null,
  project: ProjectId,
  selected: number | null,
): Shown[] {
  return actions.flatMap((a) => {
    const one = [a]
    const onTab = selected === null ? undefined : actionsAt(one, plugins, 'palette', { terminal: selected }, project)[0]
    const s = onTab ?? actionsAt(one, plugins, 'palette', { project }, project)[0]
    return s ? [s] : []
  })
}
